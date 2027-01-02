//! Full Windows WebView2 smoke test. Invoked only by desktop/tests/windows.mjs.
use super::*;
use std::collections::BTreeMap;
use tauri::webview::DownloadEvent;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment8, COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_BROWSER,
    COREWEBVIEW2_PROCESS_KIND_GPU, COREWEBVIEW2_PROCESS_KIND_RENDERER,
};
use windows_core::Interface;
use windows_sys::Win32::{
    Foundation::CloseHandle,
    System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX2},
        Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};

pub fn baseline() -> bool {
    std::env::var("LOVETV_TEST_BASELINE").as_deref() == Ok("1")
}

const BYTES_PER_MIB: f64 = 1_048_576.0;

enum ProcessGroup {
    Host,
    Browser,
    Renderer,
    Gpu,
    Other,
}

#[derive(Default)]
struct PrivateWorkingSet {
    host: usize,
    browser: usize,
    renderer: usize,
    gpu: usize,
    other: usize,
}

impl PrivateWorkingSet {
    fn total(&self) -> usize {
        self.host + self.browser + self.renderer + self.gpu + self.other
    }

    fn update_peaks(&mut self, sample: &Self) {
        self.host = self.host.max(sample.host);
        self.browser = self.browser.max(sample.browser);
        self.renderer = self.renderer.max(sample.renderer);
        self.gpu = self.gpu.max(sample.gpu);
        self.other = self.other.max(sample.other);
    }

    fn print_groups(&self, label: &str, samples: usize) {
        println!(
            "{label}, {samples} samples, host {:.1} MiB, browser {:.1} MiB, renderer {:.1} MiB, GPU {:.1} MiB, other {:.1} MiB",
            self.host as f64 / BYTES_PER_MIB,
            self.browser as f64 / BYTES_PER_MIB,
            self.renderer as f64 / BYTES_PER_MIB,
            self.gpu as f64 / BYTES_PER_MIB,
            self.other as f64 / BYTES_PER_MIB
        );
    }
}

// Only the test host and the processes reported by this isolated WebView2 profile.
// Private working set avoids double-counting shared code and mapped resources.
fn private_working_set(window: &WebviewWindow) -> Option<(Vec<u32>, PrivateWorkingSet)> {
    let (tx, rx) = std::sync::mpsc::channel();
    window
        .with_webview(move |view| {
            let mut groups = BTreeMap::from([(std::process::id(), ProcessGroup::Host)]);
            unsafe {
                let Ok(processes) = view
                    .environment()
                    .cast::<ICoreWebView2Environment8>()
                    .and_then(|env| env.GetProcessInfos())
                else {
                    return;
                };
                let mut count = 0;
                if processes.Count(&mut count).is_err() || count == 0 {
                    return;
                }
                for index in 0..count {
                    let Ok(process) = processes.GetValueAtIndex(index) else {
                        return;
                    };
                    let mut id = 0;
                    if process.ProcessId(&mut id).is_err() || id <= 0 {
                        return;
                    }
                    groups.entry(id as u32).or_insert_with(|| {
                        let mut kind = COREWEBVIEW2_PROCESS_KIND::default();
                        if process.Kind(&mut kind).is_err() {
                            return ProcessGroup::Other;
                        }
                        match kind {
                            COREWEBVIEW2_PROCESS_KIND_BROWSER => ProcessGroup::Browser,
                            COREWEBVIEW2_PROCESS_KIND_RENDERER => ProcessGroup::Renderer,
                            COREWEBVIEW2_PROCESS_KIND_GPU => ProcessGroup::Gpu,
                            _ => ProcessGroup::Other,
                        }
                    });
                }
            }
            let _ = tx.send(groups);
        })
        .ok()?;
    let groups = rx.recv_timeout(Duration::from_secs(2)).ok()?;
    let mut sample = PrivateWorkingSet::default();
    for (&id, group) in &groups {
        let mut counters = PROCESS_MEMORY_COUNTERS_EX2::default();
        let size = std::mem::size_of_val(&counters) as u32;
        // The handle is query-only and is closed before any early return.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id);
            if process.is_null() {
                return None;
            }
            let ok = GetProcessMemoryInfo(process, std::ptr::addr_of_mut!(counters).cast(), size);
            CloseHandle(process);
            if ok == 0 || counters.cb != size {
                return None;
            }
        }
        let bytes = match group {
            ProcessGroup::Host => &mut sample.host,
            ProcessGroup::Browser => &mut sample.browser,
            ProcessGroup::Renderer => &mut sample.renderer,
            ProcessGroup::Gpu => &mut sample.gpu,
            ProcessGroup::Other => &mut sample.other,
        };
        *bytes += counters.PrivateWorkingSetSize;
    }
    Some((groups.into_keys().collect(), sample))
}

#[derive(Default)]
struct SequenceMemory {
    samples: usize,
    private_peak: usize,
    processes: PrivateWorkingSet,
    gpu_samples: usize,
    dedicated_peak: u64,
    shared_peak: u64,
}

impl SequenceMemory {
    fn record(&mut self, sample: &PrivateWorkingSet, usage: Option<(u64, u64)>) {
        self.samples += 1;
        self.private_peak = self.private_peak.max(sample.total());
        self.processes.update_peaks(sample);
        if let Some((dedicated, shared)) = usage {
            self.gpu_samples += 1;
            self.dedicated_peak = self.dedicated_peak.max(dedicated);
            self.shared_peak = self.shared_peak.max(shared);
        }
    }

    fn report(&self, label: &str) {
        let mib = |bytes: u64| (bytes as f64 / BYTES_PER_MIB * 10.).round() / 10.;
        let available = self.gpu_samples > 0;
        println!(
            "Memory sample {label} {}",
            serde_json::json!({
                "samples":self.samples,
                "privatePeakMiB":mib(self.private_peak as u64),
                "rendererPrivatePeakMiB":mib(self.processes.renderer as u64),
                "gpuProcessPrivatePeakMiB":mib(self.processes.gpu as u64),
                "gpuSamples":self.gpu_samples,
                "dedicatedPeakMiB":available.then(||mib(self.dedicated_peak)),
                "sharedPeakMiB":available.then(||mib(self.shared_peak))
            })
        );
    }
}

fn sample_memory(window: &WebviewWindow, phase: &str) -> bool {
    let mut samples = Vec::new();
    for _ in 0..5 {
        thread::sleep(Duration::from_millis(500));
        let Some((pids, sample)) = private_working_set(window) else {
            return false;
        };
        let count = pids.len();
        let bytes = sample.total();
        if count < 2 || bytes == 0 {
            return false;
        }
        samples.push(bytes);
        println!(
            "{phase}, {count} processes, private working set {:.1} MiB",
            bytes as f64 / BYTES_PER_MIB
        );
    }
    samples.sort_unstable();
    println!(
        "{phase} median {:.1} MiB",
        samples[2] as f64 / BYTES_PER_MIB
    );
    true
}

// Keep the usual three-second cadence after the last switch. The test host
// does not run the production lease loop and must keep polling until settled.
fn sample_recovery(window: &WebviewWindow, mut next_check: Instant) -> bool {
    let start = Instant::now();
    let mut samples = Vec::with_capacity(20);
    for _ in 0..20 {
        thread::sleep(Duration::from_millis(500));
        if Instant::now() >= next_check {
            next_check = Instant::now() + Duration::from_secs(3);
            memory::trim_if_idle(window);
        }
        let Some((pids, sample)) = private_working_set(window) else {
            return false;
        };
        if pids.len() < 2 || sample.total() == 0 {
            return false;
        }
        samples.push(serde_json::json!({
            "elapsedMs": start.elapsed().as_millis(),
            "privateMiB": (sample.total() as f64 / BYTES_PER_MIB * 10.).round() / 10.,
            "low": memory::is_low(window),
        }));
    }
    println!("Switch recovery {}", serde_json::Value::Array(samples));
    memory::renderer_visible(window) == Some(true)
}

fn measure_media_idle(canvas: &WebviewWindow) -> bool {
    let start = Instant::now();
    thread::sleep(Duration::from_secs(2));
    if !sample_memory(canvas, "Media settled") {
        return false;
    }
    thread::sleep(memory::IDLE_DELAY.saturating_sub(start.elapsed()));
    memory::trim_if_idle(canvas);
    thread::sleep(Duration::from_millis(500));
    if memory::is_low(canvas) != Some(!baseline()) || memory::renderer_visible(canvas) != Some(true)
    {
        return false;
    }
    thread::sleep(Duration::from_secs(1));
    memory::is_low(canvas) == Some(false)
        && memory::renderer_visible(canvas) == Some(true)
        && sample_memory(canvas, "Media idle")
}

fn measure_background(canvas: &WebviewWindow) -> bool {
    memory::set_low(canvas, true);
    let measured = memory::is_low(canvas) == Some(true)
        && (baseline() || memory::renderer_visible(canvas) == Some(false))
        && sample_memory(canvas, "Media background");
    memory::set_low(canvas, false);
    measured
        && memory::is_low(canvas) == Some(false)
        && memory::renderer_visible(canvas) == Some(true)
}

fn measure_empty_canvas(window: &WebviewWindow) -> bool {
    if !sample_memory(window, "Empty canvas") {
        return false;
    }
    memory::set_low(window, true);
    let measured = memory::is_low(window) == Some(true)
        && sample_memory(window, "Same document with background memory target");
    memory::set_low(window, false);
    measured && memory::is_low(window) == Some(false)
}

pub fn isolated_download(view: tauri::Webview, event: DownloadEvent<'_>) -> bool {
    if let DownloadEvent::Requested { url, destination } = event {
        let Ok(settings) = Settings::load() else {
            return false;
        };
        if view.label() != CANVAS || url.origin() != settings.web.origin() {
            return false;
        }
        let Some(profile) = std::env::var_os("LOVETV_TEST_PROFILE") else {
            return false;
        };
        let dir = std::path::PathBuf::from(profile);
        let scenario = std::env::var("LOVETV_TEST_DOWNLOADS").unwrap_or_default();
        *destination = if !scenario.is_empty() && url.scheme() == "http" {
            let Some(name) = url.path().strip_prefix("/fixture-download/") else {
                return false;
            };
            if !matches!(
                name,
                "sample-video.mp4" | "sample-workflow.json" | "sample-large.bin"
            ) {
                return false;
            }
            dir.join(name)
        } else if url.scheme() != "blob" {
            return false;
        } else if std::env::var("LOVETV_TEST_FEATURES").as_deref() == Ok("1")
            && !dir.join("fixture-video.mp4").exists()
        {
            dir.join("fixture-video.mp4")
        } else {
            dir.join("fixture-export.json")
        };
        println!("Isolated download requested: {}", url.scheme());
        return !destination.exists();
    }
    true
}

#[test]
#[ignore = "requires the isolated Node test service, run node desktop/tests/windows.mjs"]
fn desktop_activation() {
    let code = std::env::var("LOVETV_TEST_CODE").unwrap();
    assert!(code.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    assert!(std::env::var_os("LOVETV_TEST_PROFILE").is_some());
    let app = tauri::Builder::default()
        .any_thread()
        .manage(Access::default())
        .invoke_handler(tauri::generate_handler![unlock])
        .setup(|app| {
            show_gate(app.handle(), "startup")?;
            let handle = app.handle().clone();
            thread::spawn(move || {
                let mut locked = false;
                let measure = std::env::var("LOVETV_TEST_MEMORY").as_deref() == Ok("1");
                let mut measured = false;
                let mut moving = false;
                let mut resuming = false;
                let mut peak = PrivateWorkingSet::default();
                let mut group_peaks = PrivateWorkingSet::default();
                let mut motion_samples = 0;
                let switches = std::env::var("LOVETV_TEST_SWITCHES")
                    .ok().and_then(|v|v.parse::<usize>().ok()).unwrap_or(0).min(30);
                // The page reports only the step number. Keep all samples in the test process.
                let mut checkpoint = None;
                let mut next_check = Instant::now();
                let mut sequence_start = None;
                let features = std::env::var("LOVETV_TEST_FEATURES").as_deref() == Ok("1");
                let recovery = std::env::var("LOVETV_TEST_RECOVERY").as_deref() == Ok("1");
                let mut gpu = if features { gpu_sample::GpuSampler::new() } else { None };
                let mut sequence = SequenceMemory::default();
                let mut dense = SequenceMemory::default();
                let soak = std::env::var("LOVETV_TEST_SOAK").as_deref() == Ok("1");
                let mut project_memory = SequenceMemory::default();
                let settings = Settings::load().unwrap();
                let update = |action| reqwest::blocking::Client::new()
                    .post(settings.web.join(action).unwrap())
                    .timeout(Duration::from_secs(3))
                    .send().is_ok_and(|response| response.status().is_success());
                let max_polls = 160 + switches * 55;
                for _ in 0..max_polls {
                    thread::sleep(Duration::from_millis(if moving { 100 } else { 200 }));
                    if let Some(gate) = handle.get_webview_window(GATE) {
                        if locked {
                            let _ = gate.eval("if (!document.querySelector('#retry')?.hidden) document.querySelector('#retry')?.click()");
                            continue;
                        }
                        let _ = gate.eval(format!(
                            r#"
                        (() => {{
                          const form = document.getElementById('activation');
                          if (form && !form.hidden && !window.submitted) {{
                            window.submitted = true;
                            document.getElementById('code').value = '{}';
                            form.requestSubmit();
                          }}
                        }})();"#,
                            code
                        ));
                    } else if let Some(canvas) = handle.get_webview_window(CANVAS) {
                        if canvas.url().is_ok_and(|url| url.origin() == settings.web.origin()) {
                            if !handle.state::<Access>().allowed() {
                                break;
                            }
                            if locked {
                                if memory::is_low(&canvas) != Some(false)
                                    || handle.webview_windows().keys().any(|label| label.starts_with("secondary-"))
                                { break; }
                                let _ = canvas.eval("if(window.fixtureCanvas && (window.fixtureExport || window.fixtureDenied) && document.querySelector('.react-flow')) void fetch('/restored')");
                                if reqwest::blocking::get(settings.web.join("state").unwrap())
                                    .and_then(|r| r.text()).is_ok_and(|s| s == "restored") {
                                    handle.exit(0);
                                    return;
                                }
                                continue;
                            }
                            if !moving && !resuming {
                                let _ = canvas.eval(include_str!("../../tests/window-actions.js"));
                            }
                            let Ok(state) = reqwest::blocking::get(settings.web.join("state").unwrap()).and_then(|r| r.text()) else { break };
                            if state == "failed" { break; }
                            if switches > 0 && state.starts_with("switch-") {
                                let start = sequence_start.get_or_insert_with(|| {
                                    let _ = canvas.eval("void window.runProjectSwitches()");
                                    Instant::now()
                                });
                                let Some((pids, sample)) = private_working_set(&canvas) else { break };
                                let usage = gpu.as_mut().and_then(|g| g.sample(&pids));
                                sequence.record(&sample, usage);
                                if features && state == "switch-0" {
                                    dense.record(&sample, usage);
                                }
                                if checkpoint.as_ref() != Some(&state) {
                                    if soak {
                                        if let Some(previous) = checkpoint.as_deref() {
                                            project_memory.report(previous);
                                            project_memory = SequenceMemory::default();
                                        }
                                    }
                                    println!("Project sample {} {:.1} MiB at {:.1}s", state, sample.total() as f64 / BYTES_PER_MIB, start.elapsed().as_secs_f64());
                                    checkpoint = Some(state);
                                }
                                if soak {
                                    project_memory.record(&sample, usage);
                                }
                                if Instant::now() >= next_check {
                                    memory::trim_if_idle(&canvas);
                                    next_check = Instant::now()+Duration::from_secs(3);
                                }
                                continue;
                            }
                            if state == "media" {
                                if !moving {
                                    if !sample_memory(&canvas, "Media loaded") { break; }
                                    memory::trim_if_idle(&canvas);
                                    thread::sleep(Duration::from_millis(500));
                                    let large = std::env::var("LOVETV_TEST_LARGE").as_deref() == Ok("1");
                                    if memory::is_low(&canvas) != Some(large && large_canvas_enabled())
                                        || memory::renderer_visible(&canvas) != Some(true) {
                                        eprintln!("unexpected foreground memory policy");
                                        break;
                                    }
                                    thread::sleep(Duration::from_millis(750));
                                    if memory::is_low(&canvas) != Some(false) { break; }
                                    let _ = canvas.eval("void window.runGestures()");
                                    moving = true;
                                }
                                let Some((_, sample)) = private_working_set(&canvas) else { break };
                                motion_samples += 1;
                                group_peaks.update_peaks(&sample);
                                if sample.total() > peak.total() {
                                    peak = sample;
                                }
                                continue;
                            }
                            if state == "idle" && moving {
                                println!("Motion sampled peak {:.1} MiB", peak.total() as f64 / BYTES_PER_MIB);
                                peak.print_groups("Motion total peak breakdown", motion_samples);
                                group_peaks.print_groups("Motion group peaks", motion_samples);
                                if !measure_media_idle(&canvas) { break; }
                                moving = false;
                                resuming = true;
                                let _ = canvas.eval("void window.resumeGestures()");
                                continue;
                            }
                            if state == "canvas" {
                                if let Some(start) = sequence_start.take() {
                                    let elapsed = start.elapsed().as_secs_f64();
                                    if recovery && !sample_recovery(&canvas, next_check) { break; }
                                    if !sample_memory(&canvas, "Projects settled") {break;}
                                    println!("Project sequence peak {:.1} MiB, {} samples in {:.1}s",sequence.private_peak as f64 / BYTES_PER_MIB, sequence.samples, elapsed);
                                    if soak {
                                        if let Some(last) = checkpoint.as_deref() {
                                            project_memory.report(last);
                                        }
                                        sequence.report("sequence");
                                    }
                                    if features {
                                        dense.report("dense");
                                        sequence.report("sequence");
                                    }
                                }
                                if resuming {
                                    if !measure_background(&canvas) { break; }
                                    resuming = false;
                                }
                                if measure && !measured {
                                    if !measure_empty_canvas(&canvas) { break; }
                                    measured = true;
                                }
                                let _ = canvas.eval("window.fixtureContinue = true");
                                continue;
                            }
                            if state != "ok" { continue; }
                            if downloads::active() { continue; }
                            let scenario = std::env::var("LOVETV_TEST_DOWNLOADS").unwrap_or_default();
                            let expected = match scenario.as_str() {
                                "allow" => 4,
                                "deny" => 1,
                                _ if std::env::var("LOVETV_TEST_FEATURES").as_deref() == Ok("1") => 2,
                                _ => 1,
                            };
                            let starts = downloads::STARTS.load(Ordering::Relaxed);
                            let answers = downloads::ANSWERS.load(Ordering::Relaxed);
                            let updates = downloads::PROGRESS_UPDATES.load(Ordering::Relaxed);
                            println!("Native download events: {starts} starts, {answers} prompts, active=false, {updates} progress updates");
                            if starts != expected || (!scenario.is_empty() && answers == 0)
                                || (scenario == "allow" && updates == 0)
                            {
                                break;
                            }
                            if measure && !measured { break; }
                            if license::authorize(&settings, None).is_err() || !update("freeze") {
                                break;
                            }
                            if license::authorize(&settings, None) != Err("unavailable") {
                                break;
                            }
                            lock_canvas(&handle, "unavailable");
                            if memory::is_low(&canvas) != Some(true) { break; }
                            if handle.state::<Access>().allowed() || !update("unfreeze") {
                                break;
                            }
                            locked = true;
                        }
                    }
                }
                handle.exit(1);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap();
    assert_eq!(
        app.run_return(|_, _| {}),
        0,
        "activation window never reached the fixture"
    );
}
