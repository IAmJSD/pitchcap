use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::devices;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Word {
    pub text: String,
    /// seconds, relative to the mic recording
    pub start: f64,
    pub end: f64,
}

fn find_model() -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = vec![];
    if let Ok(p) = std::env::var("PITCHCAP_MODEL") {
        candidates.push(PathBuf::from(p));
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.push(home.join(".pitchcap/models/ggml-base.en.bin"));
        candidates.push(home.join("Movies/PitchCap/models/ggml-base.en.bin"));
    }
    // dev checkout: pitchcap/models next to src-tauri
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../models/ggml-base.en.bin"));
    candidates
        .into_iter()
        .find(|p| p.exists())
        .ok_or_else(|| "Whisper model not found. Download ggml-base.en.bin into ~/.pitchcap/models/".into())
}

#[derive(Deserialize)]
struct WhisperJson {
    transcription: Vec<WhisperSeg>,
}
#[derive(Deserialize)]
struct WhisperSeg {
    offsets: WhisperOffsets,
    text: String,
}
#[derive(Deserialize)]
struct WhisperOffsets {
    from: u64,
    to: u64,
}

/// Transcribe the mic track of a recording to word-level timestamps. Cached per recording.
pub fn transcribe(dir: &Path) -> Result<Vec<Word>, String> {
    let cache = dir.join("words.json");
    if cache.exists() {
        let raw = std::fs::read_to_string(&cache).map_err(|e| e.to_string())?;
        return serde_json::from_str(&raw).map_err(|e| e.to_string());
    }

    let mic = dir.join("mic.m4a");
    if !mic.exists() {
        return Err("No microphone track in this recording, so there is nothing to transcribe.".into());
    }

    let wav = dir.join("audio16k.wav");
    let ffmpeg = devices::ffmpeg()?;
    let st = Command::new(ffmpeg)
        .args(["-hide_banner", "-y", "-i"])
        .arg(&mic)
        .args(["-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le"])
        .arg(&wav)
        .output()
        .map_err(|e| format!("ffmpeg wav extract: {e}"))?;
    if !st.status.success() {
        return Err(format!(
            "audio extraction failed: {}",
            String::from_utf8_lossy(&st.stderr).lines().last().unwrap_or("")
        ));
    }

    let cli = devices::find_bin("whisper-cli")
        .ok_or_else(|| "whisper-cli not found — install with `brew install whisper-cpp`".to_string())?;
    let model = find_model()?;
    let out_base = dir.join("whisper");
    let st = Command::new(cli)
        .arg("-m")
        .arg(&model)
        .arg("-f")
        .arg(&wav)
        .args(["-ml", "1", "-sow", "-oj", "-np", "-of"])
        .arg(&out_base)
        .output()
        .map_err(|e| format!("whisper-cli: {e}"))?;
    if !st.status.success() {
        return Err(format!(
            "whisper failed: {}",
            String::from_utf8_lossy(&st.stderr).lines().last().unwrap_or("")
        ));
    }

    let raw = std::fs::read_to_string(dir.join("whisper.json")).map_err(|e| format!("read whisper.json: {e}"))?;
    let parsed: WhisperJson = serde_json::from_str(&raw).map_err(|e| format!("parse whisper.json: {e}"))?;

    let mut words: Vec<Word> = vec![];
    for seg in parsed.transcription {
        let text = seg.text.trim().to_string();
        if text.is_empty() {
            continue;
        }
        // skip non-speech markers like [BLANK_AUDIO], (music)
        if (text.starts_with('[') && text.ends_with(']')) || (text.starts_with('(') && text.ends_with(')')) {
            continue;
        }
        words.push(Word {
            text,
            start: seg.offsets.from as f64 / 1000.0,
            end: (seg.offsets.to.max(seg.offsets.from + 50)) as f64 / 1000.0,
        });
    }

    std::fs::write(&cache, serde_json::to_string(&words).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(words)
}
