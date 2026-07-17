pub mod devices;
pub mod export;
pub mod recorder;
pub mod transcribe;

use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::menu::{Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, Wry};
use tauri_plugin_global_shortcut::ShortcutState;

use recorder::{ActiveRecording, Region};

#[derive(Default)]
pub struct AppState {
    active: Mutex<Option<ActiveRecording>>,
    last_dir: Mutex<Option<PathBuf>>,
    /// set only by the tray's Quit item — the one intentional way to exit
    quitting: std::sync::atomic::AtomicBool,
}

pub fn recordings_root() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    home.join("Movies").join("PitchCap")
}

fn is_recording(app: &AppHandle) -> bool {
    app.state::<AppState>().active.lock().unwrap().is_some()
}

// ---------------- windows ----------------

fn open_overlay(app: &AppHandle) -> Result<(), String> {
    if is_recording(app) {
        return Ok(());
    }
    if let Some(w) = app.get_webview_window("overlay") {
        let _ = w.set_focus();
        return Ok(());
    }
    let monitor = app
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("no monitor")?;
    let scale = monitor.scale_factor();
    let size = monitor.size().to_logical::<f64>(scale);
    let pos = monitor.position().to_logical::<f64>(scale);

    WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html".into()))
        .title("Select Region")
        .position(pos.x, pos.y)
        .inner_size(size.width, size.height)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .accept_first_mouse(true)
        .visible_on_all_workspaces(true)
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn open_recording_windows(app: &AppHandle, region: &Region) -> Result<(), String> {
    let pad = 3.0;
    WebviewWindowBuilder::new(app, "border", WebviewUrl::App("index.html".into()))
        .title("Recording Border")
        .position(region.x - pad, region.y - pad)
        .inner_size(region.w + pad * 2.0, region.h + pad * 2.0)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .focused(false)
        .build()
        .map_err(|e| e.to_string())?
        .set_ignore_cursor_events(true)
        .map_err(|e| e.to_string())?;

    let chip_w = 250.0;
    let chip_h = 46.0;
    let monitor_h = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.size().to_logical::<f64>(m.scale_factor()).height)
        .unwrap_or(10_000.0);
    let below = region.y + region.h + 14.0;
    let chip_y = if below + chip_h > monitor_h { (region.y - chip_h - 14.0).max(0.0) } else { below };
    WebviewWindowBuilder::new(app, "chip", WebviewUrl::App("index.html".into()))
        .title("Recording Controls")
        .position(region.x + region.w / 2.0 - chip_w / 2.0, chip_y)
        .inner_size(chip_w, chip_h)
        .transparent(true)
        .decorations(false)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible_on_all_workspaces(true)
        .focused(false)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn close_window(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.close();
    }
}

/// Menu-bar app: only show a Dock icon while the editor window exists.
fn set_dock_visible(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if visible {
            tauri::ActivationPolicy::Regular
        } else {
            tauri::ActivationPolicy::Accessory
        };
        let _ = app.set_activation_policy(policy);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, visible);
}

fn open_editor(app: &AppHandle) -> Result<(), String> {
    set_dock_visible(app, true);
    if let Some(w) = app.get_webview_window("editor") {
        let _ = w.set_focus();
        // reload so it picks up the newest project
        let _ = w.eval("window.location.reload()");
        return Ok(());
    }
    WebviewWindowBuilder::new(app, "editor", WebviewUrl::App("index.html".into()))
        .title("PitchCap Editor")
        .inner_size(1380.0, 880.0)
        .min_inner_size(980.0, 620.0)
        .focused(true)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------- tray ----------------

fn build_tray_menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let record_i = MenuItemBuilder::with_id("record", "Record Region\t⌘⇧6").build(app)?;
    let open_i = MenuItemBuilder::with_id("open_last", "Open Editor").build(app)?;
    let quit_i = MenuItemBuilder::with_id("quit", "Quit PitchCap").build(app)?;
    MenuBuilder::new(app)
        .item(&record_i)
        .item(&open_i)
        .separator()
        .item(&quit_i)
        .build()
}

/// While recording, the menu-bar item is a plain stop button: stop icon, no
/// menu, a left click stops the recording. Idle, it shows the regular menu.
fn set_tray_recording(app: &AppHandle, recording: bool) {
    let Some(tray) = app.tray_by_id("pitchcap-tray") else { return };
    if recording {
        if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray-rec.png")) {
            let _ = tray.set_icon(Some(icon));
            let _ = tray.set_icon_as_template(true);
        }
        let _ = tray.set_menu(None::<Menu<Wry>>);
        let _ = tray.set_show_menu_on_left_click(false);
        let _ = tray.set_tooltip(Some("Click to stop recording"));
    } else {
        if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")) {
            let _ = tray.set_icon(Some(icon));
            let _ = tray.set_icon_as_template(true);
        }
        if let Ok(menu) = build_tray_menu(app) {
            let _ = tray.set_menu(Some(menu));
        }
        let _ = tray.set_show_menu_on_left_click(true);
        let _ = tray.set_tooltip(Some("PitchCap"));
    }
}

// ---------------- record flow ----------------

fn stop_impl(app: &AppHandle) -> Result<(), String> {
    let rec = {
        let state = app.state::<AppState>();
        let taken = state.active.lock().unwrap().take();
        taken
    };
    let Some(rec) = rec else { return Ok(()) };
    set_tray_recording(app, false);
    close_window(app, "border");
    close_window(app, "chip");

    let dir = recorder::finish(rec)?;
    {
        let state = app.state::<AppState>();
        *state.last_dir.lock().unwrap() = Some(dir.clone());
    }
    let _ = std::fs::write(recordings_root().join("last.txt"), dir.to_string_lossy().as_bytes());
    open_editor(app)?;
    Ok(())
}

fn toggle_record(app: &AppHandle) {
    if is_recording(app) {
        let app = app.clone();
        std::thread::spawn(move || {
            if let Err(e) = stop_impl(&app) {
                eprintln!("pitchcap: stop failed: {e}");
            }
        });
    } else {
        let _ = open_overlay(app);
    }
}

// ---------------- commands ----------------

#[tauri::command]
fn get_devices() -> Result<devices::DeviceInfo, String> {
    devices::list()
}

#[tauri::command]
fn start_selection(app: AppHandle) -> Result<(), String> {
    open_overlay(&app)
}

#[tauri::command]
fn cancel_selection(app: AppHandle) {
    close_window(&app, "overlay");
}

#[tauri::command]
fn start_recording(app: AppHandle, state: State<'_, AppState>, opts: recorder::RecordOptions) -> Result<(), String> {
    close_window(&app, "overlay");
    if state.active.lock().unwrap().is_some() {
        return Err("already recording".into());
    }
    let rec = recorder::start(&opts)?;
    open_recording_windows(&app, &opts.region)?;
    *state.active.lock().unwrap() = Some(rec);
    set_tray_recording(&app, true);
    Ok(())
}

#[tauri::command]
fn stop_recording(app: AppHandle) -> Result<(), String> {
    stop_impl(&app)
}

#[derive(Serialize)]
struct RecordingStatus {
    recording: bool,
    started_at: Option<u128>,
    sources: Vec<String>,
}

#[tauri::command]
fn recording_status(state: State<'_, AppState>) -> RecordingStatus {
    let guard = state.active.lock().unwrap();
    match guard.as_ref() {
        Some(r) => RecordingStatus {
            recording: true,
            started_at: Some(r.started_at),
            sources: r.children.iter().map(|(n, _)| n.clone()).collect(),
        },
        None => RecordingStatus { recording: false, started_at: None, sources: vec![] },
    }
}

#[derive(Serialize)]
struct ProjectData {
    dir: String,
    meta: recorder::ProjectMeta,
    /// absolute paths per source key
    paths: HashMap<String, String>,
}

#[tauri::command]
fn get_project(state: State<'_, AppState>) -> Result<Option<ProjectData>, String> {
    let dir = {
        let d = state.last_dir.lock().unwrap().clone();
        match d {
            Some(d) => d,
            None => {
                let last = recordings_root().join("last.txt");
                match std::fs::read_to_string(last) {
                    Ok(s) if !s.trim().is_empty() => PathBuf::from(s.trim()),
                    _ => return Ok(None),
                }
            }
        }
    };
    let pj = dir.join("project.json");
    if !pj.exists() {
        return Ok(None);
    }
    let meta: recorder::ProjectMeta =
        serde_json::from_str(&std::fs::read_to_string(pj).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let paths = meta
        .files
        .iter()
        .map(|(k, v)| (k.clone(), dir.join(v).to_string_lossy().to_string()))
        .collect();
    Ok(Some(ProjectData { dir: dir.to_string_lossy().to_string(), meta, paths }))
}

/// Dump the bundled whisper model to ~/.pitchcap/models on first use so the
/// external whisper-cli (and dev builds) can read it from a stable path.
fn ensure_model(app: &AppHandle) {
    let Some(home) = std::env::var_os("HOME").map(PathBuf::from) else { return };
    let dest = home.join(".pitchcap/models/ggml-base.en.bin");
    if dest.exists() {
        return;
    }
    let Ok(res) = app
        .path()
        .resolve("models/ggml-base.en.bin", tauri::path::BaseDirectory::Resource)
    else {
        return;
    };
    if res.exists() {
        if let Some(parent) = dest.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        // copy via a temp name so a crash mid-copy never leaves a truncated model
        let tmp = dest.with_extension("bin.partial");
        if std::fs::copy(&res, &tmp).is_ok() {
            let _ = std::fs::rename(&tmp, &dest);
        } else {
            let _ = std::fs::remove_file(&tmp);
        }
    }
}

#[tauri::command]
fn transcribe_project(app: AppHandle, state: State<'_, AppState>) -> Result<Vec<transcribe::Word>, String> {
    let dir = state
        .last_dir
        .lock()
        .unwrap()
        .clone()
        .ok_or("no active project")?;
    ensure_model(&app);
    transcribe::transcribe(&dir)
}

#[tauri::command]
fn export_video(
    app: AppHandle,
    state: State<'_, AppState>,
    edl: export::Edl,
    out_path: String,
) -> Result<String, String> {
    let dir = state
        .last_dir
        .lock()
        .unwrap()
        .clone()
        .ok_or("no active project")?;
    export::export(app, &dir, edl, &PathBuf::from(out_path))
}

#[tauri::command]
fn open_editor_window(app: AppHandle) -> Result<(), String> {
    open_editor(&app)
}

/// Delete the current recording's files and forget it as the last project.
#[tauri::command]
fn discard_project(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.last_dir.lock().unwrap().take();
    if let Some(dir) = dir {
        // only ever delete inside our own recordings folder
        if dir.starts_with(recordings_root()) && dir.join("project.json").exists() {
            std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
        }
    }
    let _ = std::fs::remove_file(recordings_root().join("last.txt"));
    Ok(())
}

#[tauri::command]
fn reveal_in_finder(path: String) {
    let _ = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).spawn();
}

// ---------------- app ----------------

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_shortcut("CommandOrControl+Shift+6")
                .expect("register shortcut")
                .with_handler(|app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        toggle_record(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            get_devices,
            start_selection,
            cancel_selection,
            start_recording,
            stop_recording,
            recording_status,
            get_project,
            transcribe_project,
            export_video,
            open_editor_window,
            discard_project,
            reveal_in_finder
        ])
        .setup(|app| {
            // start as a pure menu-bar app (no Dock icon until the editor opens)
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            std::fs::create_dir_all(recordings_root()).ok();

            // restore last recording pointer so "Open Last Recording" works across launches
            if let Ok(s) = std::fs::read_to_string(recordings_root().join("last.txt")) {
                let p = PathBuf::from(s.trim());
                if p.join("project.json").exists() {
                    *app.state::<AppState>().last_dir.lock().unwrap() = Some(p);
                }
            }

            let menu = build_tray_menu(app.handle())?;
            let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
            TrayIconBuilder::with_id("pitchcap-tray")
                .icon(icon)
                .icon_as_template(true)
                .menu(&menu)
                .show_menu_on_left_click(true)
                .tooltip("PitchCap")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "record" => {
                        let _ = open_overlay(app);
                    }
                    "open_last" => {
                        let _ = open_editor(app);
                    }
                    "quit" => {
                        app.state::<AppState>()
                            .quitting
                            .store(true, std::sync::atomic::Ordering::SeqCst);
                        app.exit(0);
                    }
                    _ => {}
                })
                // while recording the menu is detached, so clicks land here → stop
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if is_recording(app) {
                            toggle_record(app);
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|app, event| match event {
            // Stay alive as a tray app: window closes and ⌘Q both get vetoed.
            // ⌘Q instead closes the editor window ("quit to tray"); the tray's
            // Quit item sets the `quitting` flag and is the only real exit.
            tauri::RunEvent::ExitRequested { api, .. } => {
                let quitting = app
                    .state::<AppState>()
                    .quitting
                    .load(std::sync::atomic::Ordering::SeqCst);
                if !quitting {
                    api.prevent_exit();
                    close_window(app, "editor");
                }
            }
            // clicking the dock icon opens the editor
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                let _ = open_editor(app);
            }
            // editor gone → drop back to menu-bar-only (no Dock icon)
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } => {
                if label == "editor" {
                    set_dock_visible(app, false);
                }
            }
            _ => {}
        });
}
