use serde::Serialize;
use std::path::PathBuf;
use std::process::Command;

#[derive(Debug, Clone, Serialize)]
pub struct AvDevice {
    pub index: u32,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceInfo {
    pub cameras: Vec<AvDevice>,
    pub mics: Vec<AvDevice>,
    pub loopback: Option<AvDevice>,
}

/// Resolve a binary that may live in Homebrew paths not present in a GUI app's PATH.
pub fn find_bin(name: &str) -> Option<PathBuf> {
    let candidates = [
        format!("/opt/homebrew/bin/{name}"),
        format!("/usr/local/bin/{name}"),
        format!("/usr/bin/{name}"),
        format!("/usr/sbin/{name}"),
    ];
    for c in candidates {
        let p = PathBuf::from(&c);
        if p.exists() {
            return Some(p);
        }
    }
    // fall back to PATH
    let out = Command::new("/usr/bin/which").arg(name).output().ok()?;
    if out.status.success() {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !s.is_empty() {
            return Some(PathBuf::from(s));
        }
    }
    None
}

pub fn ffmpeg() -> Result<PathBuf, String> {
    find_bin("ffmpeg").ok_or_else(|| "ffmpeg not found — install with `brew install ffmpeg`".into())
}

pub fn ffprobe() -> Result<PathBuf, String> {
    find_bin("ffprobe").ok_or_else(|| "ffprobe not found — install with `brew install ffmpeg`".into())
}

/// Parse `ffmpeg -f avfoundation -list_devices true -i ""` stderr output.
pub fn list() -> Result<DeviceInfo, String> {
    let ffmpeg = ffmpeg()?;
    let out = Command::new(ffmpeg)
        .args(["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""])
        .output()
        .map_err(|e| format!("failed to run ffmpeg: {e}"))?;
    let text = String::from_utf8_lossy(&out.stderr);

    let mut cameras = vec![];
    let mut audio = vec![];
    let mut section = "";
    for line in text.lines() {
        if line.contains("video devices:") {
            section = "video";
            continue;
        }
        if line.contains("audio devices:") {
            section = "audio";
            continue;
        }
        // lines look like: [AVFoundation indev @ 0x...] [0] MacBook Air Camera
        if let Some(rest) = line.split("] [").nth(1) {
            if let Some((idx, name)) = rest.split_once("] ") {
                if let Ok(index) = idx.trim().parse::<u32>() {
                    let dev = AvDevice { index, name: name.trim().to_string() };
                    match section {
                        "video" => {
                            if !dev.name.contains("Capture screen") {
                                cameras.push(dev);
                            }
                        }
                        "audio" => audio.push(dev),
                        _ => {}
                    }
                }
            }
        }
    }

    let loopback = audio
        .iter()
        .find(|d| {
            let n = d.name.to_lowercase();
            n.contains("blackhole") || n.contains("loopback") || n.contains("soundflower")
        })
        .cloned();

    Ok(DeviceInfo { cameras, mics: audio, loopback })
}
