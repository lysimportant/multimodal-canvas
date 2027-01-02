//! WebView2 cache hints for idle, minimized and locked canvases.
use std::{
    cell::Cell,
    ffi::c_void,
    time::{Duration, Instant},
};
use tauri::{Manager, WebviewWindow, WindowEvent};
use url::Url;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2_19,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL as MemoryTarget,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW as LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL as NORMAL,
};
use webview2_com::{take_pwstr, SourceChangedEventHandler};
use windows_core::{Interface, PWSTR};

pub const IDLE_DELAY: Duration = Duration::from_secs(20);
const SWITCH_DELAY: Duration = Duration::from_millis(380);

// One canvas per app. Skip overlapping probes, expire lost callbacks after
// navigation, and reject results that no longer describe current activity.
#[derive(Default)]
pub(crate) struct Checks {
    issued: u64,
    pending: Option<(Instant, u64)>,
    switch_due: Option<(Instant, u64)>,
}

impl Checks {
    // One sleeper for a burst of navigations. A later switch replaces both
    // the deadline and the session, even if the old window was locked.
    fn queue_switch(&mut self, now: Instant, session: u64) -> bool {
        self.switch_due
            .replace((now + SWITCH_DELAY, session))
            .is_none()
    }

    fn take_switch(&mut self, now: Instant) -> Option<Result<u64, Duration>> {
        let (due, session) = self.switch_due?;
        if now < due {
            return Some(Err(due - now));
        }
        self.switch_due = None;
        Some(Ok(session))
    }

    fn start(&mut self, now: Instant, session: u64) -> Option<u64> {
        if self.pending.is_some_and(|(at, owner)| {
            owner == session && now.duration_since(at) < Duration::from_secs(12)
        }) {
            return None;
        }
        self.issued = self.issued.wrapping_add(1);
        self.pending = Some((now, session));
        Some(self.issued)
    }

    fn finish(&mut self, ticket: u64, now: Instant) -> bool {
        self.issued == ticket
            && self
                .pending
                .take()
                .is_some_and(|(at, _)| now.duration_since(at) < Duration::from_secs(2))
    }
}

fn project_path(source: &str, site: &Url) -> Option<String> {
    let url = Url::parse(source).ok()?;
    if url.origin() != site.origin() {
        return None;
    }
    let id = url.path().strip_prefix("/projects/")?;
    (!id.is_empty() && !id.contains('/')).then(|| id.to_owned())
}

pub fn watch_switches(window: &WebviewWindow, site: Url) {
    let app = window.app_handle().clone();
    let _ = window.with_webview(move |view| {
        // WebView2 notifies on pushState and back/forward. Don't expose a
        // native command to page scripts, and never retain the source URL.
        let previous = Cell::new(None);
        unsafe {
            let Ok(core) = view.controller().CoreWebView2() else {
                return;
            };
            let _ = core.add_SourceChanged(
                &SourceChangedEventHandler::create(Box::new(move |core, args| {
                    let (Some(core), Some(args)) = (core, args) else {
                        return Ok(());
                    };
                    let mut raw = PWSTR::null();
                    core.Source(&mut raw)?;
                    let next = project_path(&take_pwstr(raw), &site);
                    let old = previous.take();
                    let changed = old.is_some() && next.is_some() && old != next;
                    previous.set(next);
                    let mut new_doc = windows_core::BOOL::default();
                    args.IsNewDocument(&mut new_doc)?;
                    if changed && !new_doc.as_bool() {
                        schedule_check(&app);
                    }
                    Ok(())
                })),
                &mut 0,
            );
        }
    });
}

fn schedule_check(app: &tauri::AppHandle) {
    let access = app.state::<crate::Access>();
    let Some(session) = access.current_session() else {
        return;
    };
    if !access
        .checks
        .lock()
        .unwrap()
        .queue_switch(Instant::now(), session)
    {
        return;
    }
    let host = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let access = host.state::<crate::Access>();
        let mut delay = SWITCH_DELAY;
        loop {
            std::thread::sleep(delay);
            let next = access.checks.lock().unwrap().take_switch(Instant::now());
            match next {
                Some(Err(remaining)) => delay = remaining,
                Some(Ok(expected)) => {
                    if let Some(canvas) = host.get_webview_window(crate::CANVAS) {
                        check(&canvas, Some(expected));
                    }
                    break;
                }
                None => break,
            }
        }
    });
}

#[link(name = "user32")]
extern "system" {
    fn IsIconic(window: *mut c_void) -> i32;
}

fn is_minimized(hwnd: usize) -> bool {
    // The handle belongs to the canvas whose live window events we observe.
    unsafe { IsIconic(hwnd as *mut c_void) != 0 }
}

fn with_target(
    window: &WebviewWindow,
    change: impl FnOnce(ICoreWebView2_19, ICoreWebView2Controller) + Send + 'static,
) {
    let _ = window.with_webview(move |view| {
        // COM calls stay on the WebView2 UI thread. Older runtimes may lack this interface.
        let controller = view.controller();
        if let Ok(core) = unsafe { controller.CoreWebView2() } {
            if let Ok(target) = core.cast::<ICoreWebView2_19>() {
                change(target, controller);
            }
        }
    });
}

fn current_target(core: &ICoreWebView2_19) -> Option<MemoryTarget> {
    let mut value = NORMAL;
    unsafe { core.MemoryUsageTargetLevel(&mut value) }
        .ok()
        .map(|()| value)
}

fn target_change(
    current: Option<MemoryTarget>,
    low_requested: bool,
    minimized: bool,
) -> Option<MemoryTarget> {
    let target = if low_requested || minimized {
        LOW
    } else {
        NORMAL
    };
    (current != Some(target)).then_some(target)
}

pub fn set_low(window: &WebviewWindow, low: bool) {
    apply_policy(window, low, true);
}

fn apply_policy(window: &WebviewWindow, low: bool, update_visibility: bool) {
    let canvas = window.clone();
    with_target(window, move |core, controller| {
        let low_requested = low
            || canvas
                .app_handle()
                .try_state::<crate::Access>()
                .is_some_and(|access| !access.allowed());
        // An unlock can request normal memory before focus restores the window.
        let minimized = !low_requested && canvas.is_minimized().unwrap_or(false);
        // Hiding the host HWND alone doesn't tell the renderer it can release surfaces.
        // Keep the document and its pending work alive. Never suspend the scripting engine.
        let visible = !low_requested && !minimized;
        #[cfg(test)]
        let update_visibility = update_visibility && !crate::smoke::baseline();
        if update_visibility {
            let _ = unsafe { controller.SetIsVisible(visible) };
        }
        if let Some(target) = target_change(current_target(&core), low_requested, minimized) {
            let _ = unsafe { core.SetMemoryUsageTargetLevel(target) };
        }
    });
}

// Ask once per idle period. An idle trim must not hide a visible document,
// nor undo the background policy if the user minimizes or locks it mid-trim.
pub fn trim_if_idle(window: &WebviewWindow) {
    check(window, None);
}

fn check(window: &WebviewWindow, switch_session: Option<u64>) {
    let switched = switch_session.is_some();
    if crate::downloads::active() {
        return;
    }
    let Ok(settings) = crate::Settings::load() else {
        return;
    };
    let origin = serde_json::to_string(&settings.web.origin().ascii_serialization()).unwrap();
    let query = format!(
        "location.origin === {origin} && document.getElementById('lovetv-desktop-motion')?.readyForTrim?.({}, {switched}) === true",
        IDLE_DELAY.as_millis()
    );
    let access = window.state::<crate::Access>();
    let Some(session) = access.current_session() else {
        return;
    };
    if switched && switch_session != Some(session) {
        return;
    }
    let Some(ticket) = access.checks.lock().unwrap().start(Instant::now(), session) else {
        return;
    };
    let canvas = window.clone();
    if window
        .eval_with_callback(query, move |result| {
            let access = canvas.state::<crate::Access>();
            if !access.checks.lock().unwrap().finish(ticket, Instant::now())
                || access.current_session() != Some(session)
                || result != "true"
                || crate::downloads::active()
            {
                return;
            }
            trim_once(&canvas, session, switched);
        })
        .is_err()
    {
        access.checks.lock().unwrap().finish(ticket, Instant::now());
    }
}

fn trim_once(canvas: &WebviewWindow, session: u64, _switched: bool) {
    let restore = canvas.clone();
    with_target(canvas, move |core, _| {
        if crate::downloads::active()
            || restore.state::<crate::Access>().current_session() != Some(session)
            || current_target(&core) != Some(NORMAL)
            || unsafe { core.SetMemoryUsageTargetLevel(LOW) }.is_err()
        {
            return;
        }
        #[cfg(test)]
        if _switched {
            println!("Early trim after project switch");
        }
        tauri::async_runtime::spawn_blocking(move || {
            std::thread::sleep(Duration::from_secs(1));
            if restore.state::<crate::Access>().current_session() == Some(session) {
                apply_policy(&restore, false, false);
            }
        });
    });
}

pub fn watch_minimize(window: &WebviewWindow) {
    let canvas = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(hwnd) = canvas.hwnd() else {
            return;
        };
        let hwnd = hwnd.0 as usize;
        let initially_minimized = is_minimized(hwnd);
        let minimized = Cell::new(initially_minimized);
        let watched = canvas.clone();
        canvas.on_window_event(move |event| {
            if matches!(event, WindowEvent::Resized(_)) {
                // Tao emits Resized for WM_SIZE even on minimize and restore.
                // Check the native state locally to keep normal resize traffic out of WebView2.
                let current = is_minimized(hwnd);
                if minimized.replace(current) != current {
                    set_low(&watched, current);
                }
            }
        });
        if initially_minimized {
            set_low(&canvas, true);
        }
    });
}

#[cfg(test)]
pub fn is_low(window: &WebviewWindow) -> Option<bool> {
    let (tx, rx) = std::sync::mpsc::channel();
    with_target(window, move |core, _| {
        let _ = tx.send(current_target(&core).map(|value| value == LOW));
    });
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .ok()
        .flatten()
}

#[cfg(test)]
pub fn renderer_visible(window: &WebviewWindow) -> Option<bool> {
    let (tx, rx) = std::sync::mpsc::channel();
    with_target(window, move |_, controller| {
        let mut visible = windows_core::BOOL::default();
        if unsafe { controller.IsVisible(&mut visible) }.is_ok() {
            let _ = tx.send(visible.as_bool());
        }
    });
    rx.recv_timeout(std::time::Duration::from_secs(2)).ok()
}

#[cfg(test)]
mod tests {
    use super::{project_path, target_change, Checks, Duration, Instant, LOW, NORMAL};

    #[test]
    fn only_main_site_project_paths_participate_in_recovery() {
        let site = "https://canvas.example/".parse().unwrap();
        let path = |value: &str| project_path(value, &site);
        assert_eq!(
            path("https://canvas.example/projects/a?q=1#pos").as_deref(),
            Some("a")
        );
        for other in [
            "https://login.example/projects/a",
            "https://canvas.example:9876/projects/a",
            "https://canvas.example/projects/a/export",
            "https://canvas.example/projects/",
            "https://canvas.example/",
            "https://canvas.example/settings?project=a",
        ] {
            assert_eq!(path(other), None);
        }
    }

    #[test]
    fn rapid_switches_share_one_timer_and_use_the_latest_session() {
        let mut checks = Checks::default();
        let at = Instant::now();
        let ms = Duration::from_millis;
        assert!(checks.queue_switch(at, 1));
        assert!(!checks.queue_switch(at + ms(260), 1));
        assert_eq!(checks.take_switch(at + ms(380)), Some(Err(ms(260))));
        assert!(!checks.queue_switch(at + ms(500), 2));
        assert_eq!(checks.take_switch(at + ms(640)), Some(Err(ms(240))));
        assert_eq!(checks.take_switch(at + ms(880)), Some(Ok(2)));
        assert_eq!(checks.take_switch(at + ms(881)), None);
        assert!(checks.queue_switch(at + ms(900), 2));
        assert_eq!(checks.take_switch(at + ms(1300)), Some(Ok(2)));
    }

    #[test]
    fn only_one_probe_in_flight_and_late_results_cannot_consume_a_new_ticket() {
        let mut checks = Checks::default();
        let at = Instant::now();
        let old = checks.start(at, 1).unwrap();
        assert_eq!(checks.start(at + Duration::from_secs(11), 1), None);
        let next = at + Duration::from_secs(12);
        let current = checks.start(next, 1).unwrap();
        assert!(!checks.finish(old, next));
        assert_eq!(checks.start(next, 1), None);
        assert!(checks.finish(current, next));
        assert!(!checks.finish(current, next));
        let stale = checks.start(next, 1).unwrap();
        assert!(!checks.finish(stale, next + Duration::from_secs(2)));
        assert!(checks.start(next + Duration::from_secs(3), 1).is_some());
    }

    #[test]
    fn a_lost_callback_cannot_block_a_new_authorized_session() {
        let mut checks = Checks::default();
        let now = Instant::now();
        let old = checks.start(now, 1).unwrap();
        let new = checks.start(now, 2).unwrap();
        assert!(!checks.finish(old, now));
        assert_eq!(checks.start(now, 2), None);
        assert!(checks.finish(new, now));
    }

    #[test]
    fn minimizing_and_restoring_each_change_the_target_once() {
        assert_eq!(target_change(Some(NORMAL), false, false), None);
        assert_eq!(target_change(Some(NORMAL), false, true), Some(LOW));
        assert_eq!(target_change(Some(LOW), false, true), None);
        assert_eq!(target_change(Some(LOW), false, false), Some(NORMAL));
        assert_eq!(target_change(Some(NORMAL), false, false), None);
    }

    #[test]
    fn target_stays_low_until_the_canvas_is_both_authorized_and_restored() {
        assert_eq!(target_change(Some(NORMAL), true, false), Some(LOW));
        assert_eq!(target_change(Some(LOW), true, true), None);
        assert_eq!(target_change(Some(LOW), true, false), None);
        assert_eq!(target_change(Some(LOW), false, true), None);
        assert_eq!(target_change(Some(LOW), false, false), Some(NORMAL));
    }

    #[test]
    fn reading_the_current_target_can_fail_without_preventing_an_update() {
        assert_eq!(target_change(None, false, false), Some(NORMAL));
        assert_eq!(target_change(None, false, true), Some(LOW));
    }
}
