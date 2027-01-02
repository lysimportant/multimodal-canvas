//! WebView2 cache hints for idle, minimized and locked canvases.
use std::{cell::Cell, ffi::c_void, time::Duration};
use tauri::{Manager, WebviewWindow, WindowEvent};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Controller, ICoreWebView2_19,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL as MemoryTarget,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW as LOW,
    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL as NORMAL,
};
use windows_core::Interface;

pub const IDLE_DELAY: Duration = Duration::from_secs(20);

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
    if crate::downloads::active() {
        return;
    }
    let Ok(settings) = crate::Settings::load() else {
        return;
    };
    let origin = serde_json::to_string(&settings.web.origin().ascii_serialization()).unwrap();
    let query = format!(
        "location.origin === {origin} && document.getElementById('lovetv-desktop-motion')?.readyForTrim?.({}) === true",
        IDLE_DELAY.as_millis()
    );
    let canvas = window.clone();
    let _ = window.eval_with_callback(query, move |result| {
        if result != "true" || crate::downloads::active() {
            return;
        }
        trim_once(&canvas);
    });
}

fn trim_once(canvas: &WebviewWindow) {
    let restore = canvas.clone();
    with_target(canvas, move |core, _| {
        if current_target(&core) != Some(NORMAL)
            || unsafe { core.SetMemoryUsageTargetLevel(LOW) }.is_err()
        {
            return;
        }
        tauri::async_runtime::spawn_blocking(move || {
            std::thread::sleep(Duration::from_secs(1));
            apply_policy(&restore, false, false);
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
    use super::{target_change, LOW, NORMAL};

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
