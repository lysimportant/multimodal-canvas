//! Observe the main WebView2's downloads without taking over its save UI or reading file contents.
use crate::{Access, CANVAS};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};
use tauri::{
    window::{ProgressBarState, ProgressBarStatus},
    AppHandle, Manager, WebviewWindow,
};
use url::Url;
use webview2_com::{
    take_pwstr, BytesReceivedChangedEventHandler, ContentLoadingEventHandler,
    DownloadStartingEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2Deferral, ICoreWebView2DownloadOperation,
        ICoreWebView2PermissionRequestedEventArgs, ICoreWebView2PermissionRequestedEventArgs3,
        ICoreWebView2_4, COREWEBVIEW2_DOWNLOAD_STATE, COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS,
        COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS,
        COREWEBVIEW2_PERMISSION_STATE_ALLOW, COREWEBVIEW2_PERMISSION_STATE_DEFAULT,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    },
    PermissionRequestedEventHandler, StateChangedEventHandler,
};
use windows_core::{Interface, PWSTR};

static COUNT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
pub static STARTS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
pub static ANSWERS: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
pub static PROGRESS_UPDATES: AtomicUsize = AtomicUsize::new(0);

pub fn active() -> bool {
    COUNT.load(Ordering::Relaxed) != 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Display {
    Clear,
    Pending,
    Percent(u64),
}

fn display(jobs: &HashMap<usize, (i64, i64)>) -> Display {
    if jobs.is_empty() {
        return Display::Clear;
    }
    let mut bytes = 0u128;
    let mut total = 0u128;
    for &(done, size) in jobs.values() {
        if size <= 0 || done < 0 {
            return Display::Pending;
        }
        bytes += done.min(size) as u128;
        total += size as u128;
    }
    Display::Percent((100 * bytes / total) as u64)
}

#[derive(Default)]
struct Transfers {
    jobs: HashMap<usize, (i64, i64)>,
    previous: Option<(Instant, Display)>,
}

impl Transfers {
    fn update(&mut self, id: usize, progress: Option<(i64, i64)>) -> Option<Display> {
        let changed = match progress {
            Some(bytes) => self.jobs.insert(id, bytes).is_none(),
            None => self.jobs.remove(&id).is_some(),
        };
        if !changed
            && self
                .previous
                .is_some_and(|(time, _)| time.elapsed() < Duration::from_millis(150))
        {
            return None;
        }
        let value = display(&self.jobs);
        if self.previous.is_some_and(|(_, last)| last == value) {
            return None;
        }
        self.previous = Some((Instant::now(), value));
        Some(value)
    }
}

fn show_progress(app: &AppHandle, value: Display) {
    let (status, progress) = match value {
        Display::Clear => (ProgressBarStatus::None, None),
        Display::Pending => (ProgressBarStatus::Indeterminate, None),
        Display::Percent(n) => (ProgressBarStatus::Normal, Some(n)),
    };
    if let Some(window) = app.get_webview_window(CANVAS) {
        #[cfg(test)]
        if value != Display::Clear {
            PROGRESS_UPDATES.fetch_add(1, Ordering::Relaxed);
        }
        let _ = window.set_progress_bar(ProgressBarState {
            status: Some(status),
            progress,
        });
    }
}

fn observe(
    app: AppHandle,
    transfers: Rc<RefCell<Transfers>>,
    id: usize,
    operation: ICoreWebView2DownloadOperation,
) {
    // Never capture the COM operation in its own handlers. A resumed transfer can
    // return to IN_PROGRESS after a network interruption.
    let refresh = Rc::new(move |op: &ICoreWebView2DownloadOperation| {
        let mut state = COREWEBVIEW2_DOWNLOAD_STATE::default();
        let (mut received, mut total) = (0, -1);
        // SAFETY: the WebView delivers these events on its own STA.
        let bytes = unsafe {
            if op.State(&mut state).is_ok() && state == COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS {
                let _ = op.BytesReceived(&mut received);
                let _ = op.TotalBytesToReceive(&mut total);
                Some((received, total))
            } else {
                None
            }
        };
        let next = {
            let mut transfers = transfers.borrow_mut();
            let value = transfers.update(id, bytes);
            COUNT.store(transfers.jobs.len(), Ordering::Relaxed);
            value
        };
        // A native window call can dispatch another message on this thread.
        if let Some(value) = next {
            show_progress(&app, value);
        }
    });
    let state = refresh.clone();
    let bytes = refresh.clone();
    // SAFETY: the operation owns both event handlers and out parameters are valid.
    unsafe {
        if operation
            .add_StateChanged(
                &StateChangedEventHandler::create(Box::new(move |op, _| {
                    if let Some(op) = op {
                        state(&op);
                    }
                    Ok(())
                })),
                &mut 0,
            )
            .is_err()
        {
            return;
        }
        let _ = operation.add_BytesReceivedChanged(
            &BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
                if let Some(op) = op {
                    bytes(&op);
                }
                Ok(())
            })),
            &mut 0,
        );
    }
    refresh(&operation);
}

fn matches_site(value: &str, site: &Url) -> bool {
    Url::parse(value).is_ok_and(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.username().is_empty()
            && url.password().is_none()
            && url.origin() == site.origin()
    })
}

fn on_site(core: &ICoreWebView2, site: &Url) -> bool {
    let mut raw = PWSTR::null();
    // SAFETY: WebView2 returns a COM-allocated string, freed by take_pwstr.
    unsafe { core.Source(&mut raw) }.is_ok() && matches_site(&take_pwstr(raw), site)
}

// COM references never cross threads. The native prompt runs off the WebView2
// callback stack. Only its bool result is sent to the window's UI thread.
struct Prompt {
    args: ICoreWebView2PermissionRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    core: ICoreWebView2,
    site: Url,
    epoch: Rc<Cell<u64>>,
    requested_at: u64,
    session: u64,
}
thread_local! {
    static PROMPT: RefCell<Option<Prompt>> = const { RefCell::new(None) };
}

fn finish(app: &AppHandle, accepted: bool) {
    let Some(p) = PROMPT.with(|slot| slot.take()) else {
        return;
    };
    let allow = accepted
        && p.epoch.get() == p.requested_at
        && on_site(&p.core, &p.site)
        && app.state::<Access>().current_session() == Some(p.session);
    // SAFETY: this runs on the same UI thread as the permission event.
    unsafe {
        let _ = p.args.SetState(if allow {
            COREWEBVIEW2_PERMISSION_STATE_ALLOW
        } else {
            COREWEBVIEW2_PERMISSION_STATE_DENY
        });
        let _ = p.deferral.Complete();
    }
    #[cfg(test)]
    {
        ANSWERS.fetch_add(1, Ordering::Relaxed);
        println!("Multiple download consent: {allow}");
    }
}

#[cfg(not(test))]
fn ask(hwnd: usize) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            parent: *mut std::ffi::c_void,
            text: *const u16,
            title: *const u16,
            flags: u32,
        ) -> i32;
    }
    let text: Vec<_> =
        "画布请求连续下载多个文件。仅在你刚刚发起下载时允许。此选择不保存到浏览器配置。\0"
            .encode_utf16()
            .collect();
    let title: Vec<_> = "LoveTV · 连续下载\0".encode_utf16().collect();
    // SAFETY: valid NUL-terminated buffers and an owning HWND. Default to No.
    unsafe { MessageBoxW(hwnd as *mut _, text.as_ptr(), title.as_ptr(), 0x134) == 6 }
}

#[cfg(test)]
fn ask(_: usize) -> bool {
    std::env::var("LOVETV_TEST_DOWNLOADS").as_deref() == Ok("allow")
        || std::env::var("LOVETV_TEST_FEATURES").as_deref() == Ok("1")
}

fn permission(
    app: &AppHandle,
    core: ICoreWebView2,
    args: ICoreWebView2PermissionRequestedEventArgs,
    site: &Url,
    epoch: &Rc<Cell<u64>>,
) -> windows_core::Result<()> {
    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
    // SAFETY: all inputs here are from the live WebView2 permission callback.
    unsafe {
        args.PermissionKind(&mut kind)?;
        if kind != COREWEBVIEW2_PERMISSION_KIND_MULTIPLE_AUTOMATIC_DOWNLOADS {
            return Ok(());
        }
        let mut state = COREWEBVIEW2_PERMISSION_STATE_DEFAULT;
        args.State(&mut state)?;
        if state != COREWEBVIEW2_PERMISSION_STATE_DEFAULT {
            return Ok(());
        }
        let Ok(current) = args.cast::<ICoreWebView2PermissionRequestedEventArgs3>() else {
            return Ok(());
        };
        if current.SetSavesInProfile(false).is_err() {
            return Ok(());
        }
        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
        let mut raw = PWSTR::null();
        args.Uri(&mut raw)?;
        if !matches_site(&take_pwstr(raw), site)
            || !on_site(&core, site)
            || PROMPT.with(|slot| slot.borrow().is_some())
        {
            return Ok(());
        }
        let Some(session) = app.state::<Access>().current_session() else {
            return Ok(());
        };
        let Some(window) = app.get_webview_window(CANVAS) else {
            return Ok(());
        };
        let Ok(parent) = window.hwnd() else {
            return Ok(());
        };
        let hwnd = parent.0 as usize;
        let deferral = args.GetDeferral()?;
        PROMPT.with(|slot| {
            slot.replace(Some(Prompt {
                args,
                deferral,
                core,
                site: site.clone(),
                epoch: epoch.clone(),
                requested_at: epoch.get(),
                session,
            }))
        });
        let handle = app.clone();
        if std::thread::Builder::new()
            .spawn(move || {
                let accepted = ask(hwnd);
                let target = handle.clone();
                let _ = handle.run_on_main_thread(move || finish(&target, accepted));
            })
            .is_err()
        {
            finish(app, false);
        }
        Ok(())
    }
}

pub fn watch(window: &WebviewWindow, site: Url) {
    let app = window.app_handle().clone();
    let _ = window.with_webview(move |view| {
        // SAFETY: register handlers on the controller's owning UI thread only.
        unsafe {
            let Ok(core) = view.controller().CoreWebView2() else {
                return;
            };
            let epoch = Rc::new(Cell::new(0u64));
            let document = epoch.clone();
            if core
                .add_ContentLoading(
                    &ContentLoadingEventHandler::create(Box::new(move |_, _| {
                        document.set(document.get().wrapping_add(1));
                        Ok(())
                    })),
                    &mut 0,
                )
                .is_ok()
            {
                let host = app.clone();
                let origin = site.clone();
                let _ = core.add_PermissionRequested(
                    &PermissionRequestedEventHandler::create(Box::new(move |core, args| {
                        if let (Some(core), Some(args)) = (core, args) {
                            permission(&host, core, args, &origin, &epoch)?;
                        }
                        Ok(())
                    })),
                    &mut 0,
                );
            }
            let Ok(downloads) = core.cast::<ICoreWebView2_4>() else {
                return;
            };
            let transfers = Rc::new(RefCell::new(Transfers::default()));
            let mut id = 0usize;
            let _ = downloads.add_DownloadStarting(
                &DownloadStartingEventHandler::create(Box::new(move |core, args| {
                    if let (Some(core), Some(args)) = (core, args) {
                        let mut cancelled = windows_core::BOOL::default();
                        args.Cancel(&mut cancelled)?;
                        if !cancelled.as_bool()
                            && app.state::<Access>().allowed()
                            && on_site(&core, &site)
                        {
                            id = id.wrapping_add(1);
                            #[cfg(test)]
                            STARTS.fetch_add(1, Ordering::Relaxed);
                            observe(
                                app.clone(),
                                transfers.clone(),
                                id,
                                args.DownloadOperation()?,
                            );
                        }
                    }
                    Ok(())
                })),
                &mut 0,
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cancellation_clears_progress_immediately_and_resume_restarts_it() {
        let mut tracker = Transfers::default();
        assert_eq!(tracker.update(1, Some((0, 100))), Some(Display::Percent(0)));
        assert_eq!(tracker.update(2, Some((1, -1))), Some(Display::Pending));
        assert_eq!(tracker.update(1, Some((30, 100))), None);
        assert_eq!(tracker.update(2, None), Some(Display::Percent(30)));
        assert_eq!(tracker.update(1, None), Some(Display::Clear));
        assert_eq!(tracker.update(1, None), None);
        assert_eq!(
            tracker.update(1, Some((31, 100))),
            Some(Display::Percent(31))
        );
        assert_eq!(tracker.update(1, None), Some(Display::Clear));
    }

    #[test]
    fn old_consent_does_not_survive_lock_and_reactivation() {
        let access = Access::default();
        let grant =
            || *access.until.lock().unwrap() = Some(Instant::now() + Duration::from_secs(60));
        grant();
        let session = access.current_session().unwrap();
        grant();
        assert_eq!(access.current_session(), Some(session));
        access.revoke();
        assert_eq!(access.current_session(), None);
        grant();
        assert_ne!(access.current_session().unwrap(), session);
    }

    #[test]
    fn progress_uses_all_bytes_and_handles_unknown_lengths() {
        let mut jobs = HashMap::new();
        assert_eq!(display(&jobs), Display::Clear);
        jobs.insert(1, (40, 40));
        jobs.insert(2, (10, 60));
        assert_eq!(display(&jobs), Display::Percent(50));
        jobs.insert(3, (1, -1));
        assert_eq!(display(&jobs), Display::Pending);
        jobs.remove(&3);
        jobs.insert(2, (100, 60));
        assert_eq!(display(&jobs), Display::Percent(100));
        jobs.insert(2, (i64::MAX, i64::MAX));
        assert_eq!(display(&jobs), Display::Percent(100));
    }
    #[test]
    fn only_the_exact_canvas_site_can_prompt() {
        let url = Url::parse("https://canvas.example").unwrap();
        assert!(matches_site("https://canvas.example:443/projects/a", &url));
        for input in [
            "https://canvas.example.other",
            "https://canvas.example:8443",
            "https://name@canvas.example",
            "http://canvas.example",
            "blob:https://canvas.example/file",
            "about:blank",
            "invalid",
        ] {
            assert!(!matches_site(input, &url));
        }
    }
}
