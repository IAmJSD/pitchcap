use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::devices;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Region {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordOptions {
    pub region: Region,
    // devices are addressed by NAME: avfoundation indices shift when Continuity
    // Cameras (iPhones) come and go between device listing and record start
    pub camera: Option<String>,
    pub mic: Option<String>,
    pub system: Option<String>,
}

pub struct ActiveRecording {
    pub dir: PathBuf,
    pub id: String,
    pub opts: RecordOptions,
    pub children: Vec<(String, Child)>,
    pub started_at: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectMeta {
    pub id: String,
    pub region: Region,
    /// file names (relative to dir) for each present source
    pub files: HashMap<String, String>,
    /// duration in seconds per source key
    pub durations: HashMap<String, f64>,
    /// pixel dimensions of the screen video
    pub width: u32,
    pub height: u32,
    pub started_at: u128,
    pub stopped_at: u128,
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis()
}

pub fn start(opts: &RecordOptions) -> Result<ActiveRecording, String> {
    let id = format!("rec-{}", now_ms());
    let dir = crate::recordings_root().join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("create dir: {e}"))?;

    let r = &opts.region;
    let mut children: Vec<(String, Child)> = vec![];

    let log = |name: &str| -> Stdio {
        File::create(dir.join(format!("{name}.log"))).map(Stdio::from).unwrap_or_else(|_| Stdio::null())
    };

    // Screen: region video via macOS screencapture (finalizes cleanly on SIGINT)
    let screen_path = dir.join("screen.mov");
    let child = Command::new("/usr/sbin/screencapture")
        .arg("-v")
        .arg("-x")
        .arg(format!("-R{},{},{},{}", r.x.round(), r.y.round(), r.w.round(), r.h.round()))
        .arg(&screen_path)
        // screencapture stops recording on stdin EOF ("type any character to stop"),
        // so hold a piped stdin open for the lifetime of the Child
        .stdin(Stdio::piped())
        .stdout(log("screen"))
        .stderr(log("screen-err"))
        .spawn()
        .map_err(|e| format!("screencapture failed to start: {e}"))?;
    children.push(("screen".into(), child));

    let ffmpeg = devices::ffmpeg()?;

    if let Some(cam) = &opts.camera {
        let child = Command::new(&ffmpeg)
            .args([
                "-hide_banner", "-y", "-f", "avfoundation", "-framerate", "30",
                // force landscape 720p — iPhone Continuity cameras default to portrait
                "-video_size", "1280x720", "-pixel_format", "nv12", "-i",
            ])
            .arg(format!("{cam}:none"))
            .args(["-c:v", "h264_videotoolbox", "-b:v", "6M", "-pix_fmt", "yuv420p"])
            .arg(dir.join("camera.mp4"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log("camera"))
            .spawn()
            .map_err(|e| format!("camera ffmpeg failed to start: {e}"))?;
        children.push(("camera".into(), child));
    }

    if let Some(mic) = &opts.mic {
        let child = Command::new(&ffmpeg)
            .args(["-hide_banner", "-y", "-f", "avfoundation", "-i"])
            .arg(format!(":{mic}"))
            .args(["-c:a", "aac", "-b:a", "192k"])
            .arg(dir.join("mic.m4a"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log("mic"))
            .spawn()
            .map_err(|e| format!("mic ffmpeg failed to start: {e}"))?;
        children.push(("mic".into(), child));
    }

    if let Some(sys) = &opts.system {
        let child = Command::new(&ffmpeg)
            .args(["-hide_banner", "-y", "-f", "avfoundation", "-i"])
            .arg(format!(":{sys}"))
            .args(["-c:a", "aac", "-b:a", "192k"])
            .arg(dir.join("system.m4a"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log("system"))
            .spawn()
            .map_err(|e| format!("system-audio ffmpeg failed to start: {e}"))?;
        children.push(("system".into(), child));
    }

    Ok(ActiveRecording { dir, id, opts: opts.clone(), children, started_at: now_ms() })
}

/// Signal all capture processes to stop, wait for files to finalize, probe them,
/// and write project.json. Returns the recording dir.
pub fn finish(mut rec: ActiveRecording) -> Result<PathBuf, String> {
    for (_, child) in &rec.children {
        unsafe {
            libc::kill(child.id() as i32, libc::SIGINT);
        }
    }
    for (name, child) in rec.children.iter_mut() {
        let deadline = std::time::Instant::now() + Duration::from_secs(8);
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if std::time::Instant::now() > deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        eprintln!("pitchcap: force-killed {name} recorder");
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(_) => break,
            }
        }
    }

    let stopped_at = now_ms();
    let mut files = HashMap::new();
    let mut durations = HashMap::new();
    for (key, fname) in [
        ("screen", "screen.mov"),
        ("camera", "camera.mp4"),
        ("mic", "mic.m4a"),
        ("system", "system.m4a"),
    ] {
        let p = rec.dir.join(fname);
        if p.exists() {
            if let Some(d) = probe_duration(&p) {
                if d > 0.05 {
                    files.insert(key.to_string(), fname.to_string());
                    durations.insert(key.to_string(), d);
                }
            }
        }
    }
    if !files.contains_key("screen") {
        return Err(
            "Screen recording produced no video. Grant Screen Recording permission (System Settings → Privacy & Security) to the app/terminal running PitchCap, then try again."
                .into(),
        );
    }

    let (width, height) = probe_dims(&rec.dir.join("screen.mov")).unwrap_or((0, 0));

    let meta = ProjectMeta {
        id: rec.id.clone(),
        region: rec.opts.region.clone(),
        files,
        durations,
        width,
        height,
        started_at: rec.started_at,
        stopped_at,
    };
    let json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
    std::fs::write(rec.dir.join("project.json"), json).map_err(|e| e.to_string())?;
    Ok(rec.dir.clone())
}

pub fn probe_duration(p: &Path) -> Option<f64> {
    let ffprobe = devices::ffprobe().ok()?;
    let out = Command::new(ffprobe)
        .args(["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0"])
        .arg(p)
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse::<f64>().ok()
}

pub fn probe_dims(p: &Path) -> Option<(u32, u32)> {
    let ffprobe = devices::ffprobe().ok()?;
    let out = Command::new(ffprobe)
        .args([
            "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
            "-of", "csv=s=x:p=0",
        ])
        .arg(p)
        .output()
        .ok()?;
    let s = String::from_utf8_lossy(&out.stdout);
    let mut it = s.trim().split('x');
    let w = it.next()?.parse().ok()?;
    let h = it.next()?.parse().ok()?;
    Some((w, h))
}
