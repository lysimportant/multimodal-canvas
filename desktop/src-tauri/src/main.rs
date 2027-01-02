#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod device;
#[cfg(windows)]
mod downloads;
#[cfg(all(test, windows))]
mod gpu_sample;
mod license;
#[cfg(windows)]
mod memory;
mod resources;
mod settings;
#[cfg(all(test, windows))]
mod smoke;

use settings::Settings;
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse},
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

const GATE: &str = "activation";
const CANVAS: &str = "canvas";
static POPUP: AtomicU64 = AtomicU64::new(0);

fn large_canvas_enabled() -> bool {
    #[cfg(test)]
    {
        !smoke::baseline() && std::env::var("LOVETV_TEST_PREVIOUS").as_deref() != Ok("1")
    }
    #[cfg(not(test))]
    {
        true
    }
}

fn sustained_mode() -> bool {
    #[cfg(test)]
    return large_canvas_enabled()
        && [
            "LOVETV_TEST_V04",
            "LOVETV_TEST_V05",
            "LOVETV_TEST_V06",
            "LOVETV_TEST_V07",
            "LOVETV_TEST_V08",
        ]
        .iter()
        .all(|flag| std::env::var(flag).as_deref() != Ok("1"));
    #[cfg(not(test))]
    true
}

fn canvas_runtime(settings: &Settings) -> String {
    #[cfg(test)]
    if smoke::baseline() {
        return String::new();
    }
    let origin = serde_json::to_string(&settings.web.origin().ascii_serialization()).unwrap();
    let large = large_canvas_enabled();
    let adaptive = large;
    #[cfg(test)]
    let adaptive = adaptive && std::env::var("LOVETV_TEST_V04").as_deref() != Ok("1");
    let lite = adaptive && resources::constrained();
    #[cfg(test)]
    let lite = adaptive && (lite || std::env::var("LOVETV_TEST_LITE").as_deref() == Ok("1"));
    let mut css = include_str!("motion.css").to_owned();
    if large {
        css.push_str(include_str!("large-canvas.css"));
    }
    if lite {
        css.push_str(include_str!("reduced-effects.css"));
    }
    let motion = adaptive;
    #[cfg(test)]
    let motion = motion && std::env::var("LOVETV_TEST_V05").as_deref() != Ok("1");
    if motion {
        css.push_str(include_str!("gpu-motion.css"));
    }
    let dense = motion;
    #[cfg(test)]
    let dense = dense && std::env::var("LOVETV_TEST_V06").as_deref() != Ok("1");
    if dense {
        css.push_str(include_str!("dense-pan.css"));
    }
    let responsive = dense;
    #[cfg(test)]
    let responsive = responsive && std::env::var("LOVETV_TEST_V07").as_deref() != Ok("1");
    if responsive {
        css.push_str(include_str!("dense-preview.css"));
    }
    let sustained = sustained_mode();
    let css = serde_json::to_string(&css).unwrap();
    format!(
        "({})({origin}, {css}, {large}, {adaptive}, {lite}, {responsive}, {sustained});",
        include_str!("canvas.js")
    )
}

#[derive(Default)]
struct Access {
    #[cfg(windows)]
    checks: Mutex<memory::Checks>,
    until: Mutex<Option<Instant>>,
    pending: AtomicBool,
    session: AtomicU64,
}

impl Access {
    fn revoke(&self) {
        let mut until = self.until.lock().unwrap();
        *until = None;
        self.session.fetch_add(1, Ordering::Relaxed);
    }

    fn current_session(&self) -> Option<u64> {
        let until = self.until.lock().unwrap();
        until
            .is_some_and(|deadline| deadline > Instant::now())
            .then(|| self.session.load(Ordering::Relaxed))
    }

    fn allowed(&self) -> bool {
        self.current_session().is_some()
    }
}

fn focus(window: &WebviewWindow) {
    #[cfg(test)]
    if std::env::var_os("LOVETV_TEST_PROFILE").is_some() {
        return;
    }
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

fn build_window<'a>(
    app: &'a AppHandle,
    label: &str,
    url: WebviewUrl,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let builder = WebviewWindowBuilder::new(app, label, url);
    #[cfg(all(test, windows))]
    if let Some(profile) = std::env::var_os("LOVETV_TEST_PROFILE") {
        return builder
            .on_download(smoke::isolated_download)
            .data_directory(profile.into())
            .visible(false)
            .focused(false);
    }
    builder
}

fn show_gate(app: &AppHandle, reason: &str) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(GATE) {
        focus(&window);
        return Ok(());
    }
    let window = build_window(app, GATE, WebviewUrl::App("index.html".into()))
        .title("LoveTV · 设备授权")
        .inner_size(500., 580.)
        .min_inner_size(390., 480.)
        .center()
        .devtools(false)
        .initialization_script(format!("window.activationReason = '{}';", reason))
        .on_navigation(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.host_str() == Some("tauri.localhost")
                && url.port().is_none()
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    focus(&window);
    Ok(())
}

// Canvas -> wallet -> checkout. WebView2 must carry the original form POST and opener.
fn open_popup(
    app: &AppHandle,
    url: url::Url,
    features: NewWindowFeatures,
    depth: u8,
) -> NewWindowResponse<tauri::Wry> {
    let Ok(config) = Settings::load() else {
        return NewWindowResponse::Deny;
    };
    if depth > 2
        || !app.state::<Access>().allowed()
        || (url.as_str() != "about:blank" && !config.permits(&url))
    {
        return NewWindowResponse::Deny;
    }
    let guard = app.clone();
    let host = app.clone();
    let popup = build_window(
        app,
        &format!("secondary-{}", POPUP.fetch_add(1, Ordering::Relaxed)),
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .title("LoveTV")
    .window_features(features)
    .disable_drag_drop_handler()
    .devtools(false)
    .on_navigation(move |url| {
        guard.state::<Access>().allowed() && (url.as_str() == "about:blank" || config.permits(url))
    })
    .on_new_window(move |url, features| open_popup(&host, url, features, depth + 1))
    .build();
    match popup {
        Ok(window) if app.state::<Access>().allowed() => NewWindowResponse::Create { window },
        Ok(window) => {
            let _ = window.destroy();
            NewWindowResponse::Deny
        }
        Err(_) => NewWindowResponse::Deny,
    }
}

fn show_canvas(app: &AppHandle, settings: &Settings) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(CANVAS) {
        window.set_enabled(true)?;
        #[cfg(windows)]
        memory::set_low(&window, false);
        focus(&window);
        return Ok(());
    }
    let host = app.clone();
    let popup_host = app.clone();
    let window = build_window(app, CANVAS, WebviewUrl::External(settings.web.clone()))
        .initialization_script(canvas_runtime(settings))
        .title("LoveTV · 创作画布")
        .inner_size(1360., 860.)
        .min_inner_size(820., 560.)
        .center()
        .devtools(false)
        .disable_drag_drop_handler()
        .on_navigation(move |url| {
            host.state::<Access>().allowed() && Settings::load().is_ok_and(|s| s.permits(url))
        })
        .on_new_window(move |url, features| open_popup(&popup_host, url, features, 1))
        .build()?;
    #[cfg(windows)]
    {
        memory::watch_minimize(&window);
        if sustained_mode() {
            memory::watch_switches(&window, settings.web.clone());
        }
        downloads::watch(&window, settings.web.clone());
    }
    focus(&window);
    Ok(())
}

fn lock_canvas(app: &AppHandle, reason: &'static str) {
    app.state::<Access>().revoke();
    for (label, window) in app.webview_windows() {
        if label == CANVAS {
            // Keep the active document alive while disconnected, including pending edits.
            let _ = window.set_enabled(false);
            let _ = window.hide();
            #[cfg(windows)]
            memory::set_low(&window, true);
        } else if label.starts_with("secondary-") {
            let _ = window.destroy();
        }
    }
    if show_gate(app, reason).is_err() {
        app.exit(1);
    }
}

#[tauri::command]
async fn unlock(window: WebviewWindow, code: Option<String>) -> Result<(), &'static str> {
    if window.label() != GATE
        || window.url().map_err(|_| "window")?.host_str() != Some("tauri.localhost")
    {
        return Err("window");
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let access = app.state::<Access>();
        if access.pending.swap(true, Ordering::AcqRel) {
            return Err("busy");
        }
        let result = (|| {
            let settings = Settings::load()?;
            let deadline = license::authorize(&settings, code.as_deref())?;
            *access.until.lock().unwrap() = Some(deadline);
            if show_canvas(&app, &settings).is_err() {
                access.revoke();
                return Err("window");
            }
            let _ = window.destroy();
            Ok(())
        })();
        access.pending.store(false, Ordering::Release);
        result
    })
    .await
    .map_err(|_| "window")?
}

fn monitor(app: AppHandle) {
    let access = app.state::<Access>();
    let mut retry = Instant::now();
    #[cfg(windows)]
    let mut next_idle_check = Instant::now();
    loop {
        thread::sleep(Duration::from_secs(1));
        let Some(until) = *access.until.lock().unwrap() else {
            continue;
        };
        let now = Instant::now();
        #[cfg(windows)]
        if now >= next_idle_check && until.saturating_duration_since(now) > Duration::from_secs(60)
        {
            next_idle_check = now + Duration::from_secs(3);
            if let Some(canvas) = app.get_webview_window(CANVAS) {
                memory::trim_if_idle(&canvas);
            }
        }
        if now < until && (now < retry || until.duration_since(now) > Duration::from_secs(60)) {
            continue;
        }
        if access.pending.swap(true, Ordering::AcqRel) {
            continue;
        }
        if now >= until {
            lock_canvas(&app, "expired");
        } else if until.duration_since(now) < Duration::from_secs(22) {
            // Never let a synchronous network timeout keep a document usable past expiry.
            retry = until;
        } else {
            match Settings::load().and_then(|s| license::authorize(&s, None)) {
                Ok(deadline) => {
                    *access.until.lock().unwrap() = Some(deadline);
                    retry = Instant::now() + Duration::from_secs(60);
                }
                Err("unavailable") => lock_canvas(&app, "unavailable"),
                Err(_) if Instant::now() >= until => lock_canvas(&app, "expired"),
                Err(_) => retry = Instant::now() + Duration::from_secs(15),
            }
        }
        access.pending.store(false, Ordering::Release);
    }
}

#[cfg(windows)]
fn confirm_exit(window: &tauri::Window) -> bool {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(
            parent: *mut std::ffi::c_void,
            text: *const u16,
            title: *const u16,
            flags: u32,
        ) -> i32;
    }
    let Ok(parent) = window.hwnd() else {
        return false;
    };
    let message: Vec<u16> = "退出前请确认画布已保存，未完成的上传和下载会中断。确定退出？\0"
        .encode_utf16()
        .collect();
    let title: Vec<u16> = "LoveTV · 退出画布\0".encode_utf16().collect();
    // MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2, IDYES
    unsafe { MessageBoxW(parent.0, message.as_ptr(), title.as_ptr(), 0x134) == 6 }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            let target = if app.state::<Access>().allowed() {
                CANVAS
            } else {
                GATE
            };
            if let Some(window) = app.get_webview_window(target) {
                focus(&window);
            }
        }))
        .manage(Access::default())
        .invoke_handler(tauri::generate_handler![unlock])
        .setup(|app| {
            show_gate(app.handle(), "startup")?;
            let handle = app.handle().clone();
            thread::spawn(move || monitor(handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if matches!(window.label(), GATE | CANVAS) {
                    #[cfg(windows)]
                    if window.get_webview_window(CANVAS).is_some() && !confirm_exit(window) {
                        api.prevent_close();
                        return;
                    }
                    window.app_handle().exit(0);
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("LoveTV desktop failed to start");
}
