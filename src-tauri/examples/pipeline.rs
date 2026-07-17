// End-to-end test of the transcribe + export pipelines against synthetic media.
// Usage: cargo run --example pipeline -- <workdir>
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

use pitchcap_lib::export::{CamXf, Edl, NormRect, Seg, TimeRange};
use pitchcap_lib::recorder::{probe_dims, probe_duration, ProjectMeta, Region};

fn run(cmd: &mut Command) {
    let out = cmd.output().expect("spawn");
    if !out.status.success() {
        panic!(
            "command failed: {:?}\n{}",
            cmd,
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let dir = Path::new(args.get(1).map(String::as_str).unwrap_or("/tmp/pitchcap-test"));
    std::fs::create_dir_all(dir).unwrap();
    let ffmpeg = pitchcap_lib::devices::ffmpeg().unwrap();

    // --- synthesize media: 10s screen, 9.4s camera, ~8s speech mic (offsets exercise end-align) ---
    println!("synthesizing media…");
    run(Command::new(&ffmpeg).args([
        "-hide_banner", "-y", "-f", "lavfi", "-i", "testsrc2=duration=10:size=1280x800:rate=30",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]).arg(dir.join("screen.mov")));
    run(Command::new(&ffmpeg).args([
        "-hide_banner", "-y", "-f", "lavfi", "-i", "smptebars=duration=9.4:size=640x480:rate=30",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]).arg(dir.join("camera.mp4")));
    let aiff = dir.join("speech.aiff");
    run(Command::new("/usr/bin/say").args([
        "-o", aiff.to_str().unwrap(),
        "Hello and welcome to the pitch cap editor test. The quick brown fox jumps over the lazy dog. Editing video by words is fun.",
    ]));
    run(Command::new(&ffmpeg).args(["-hide_banner", "-y", "-i"]).arg(&aiff).args([
        "-c:a", "aac", "-b:a", "160k",
    ]).arg(dir.join("mic.m4a")));

    // --- project.json via the real ProjectMeta struct so the schema always matches ---
    let mut files = HashMap::new();
    let mut durations = HashMap::new();
    for (k, f) in [("screen", "screen.mov"), ("camera", "camera.mp4"), ("mic", "mic.m4a")] {
        files.insert(k.to_string(), f.to_string());
        durations.insert(k.to_string(), probe_duration(&dir.join(f)).unwrap());
    }
    let (w, h) = probe_dims(&dir.join("screen.mov")).unwrap();
    let meta = ProjectMeta {
        id: "test".into(),
        region: Region { x: 0.0, y: 0.0, w: w as f64, h: h as f64 },
        files,
        durations: durations.clone(),
        width: w,
        height: h,
        started_at: 0,
        stopped_at: 0,
    };
    std::fs::write(dir.join("project.json"), serde_json::to_string_pretty(&meta).unwrap()).unwrap();

    // --- transcribe ---
    println!("transcribing…");
    let words = pitchcap_lib::transcribe::transcribe(dir).unwrap();
    println!(
        "  {} words: {:?} … {:?}",
        words.len(),
        words.first().map(|w| (&w.text, w.start)),
        words.last().map(|w| (&w.text, w.end))
    );
    assert!(words.len() >= 15, "expected >=15 words, got {}", words.len());

    // --- export: 3 segments (one 2x), crop, camera overlay ---
    println!("exporting…");
    let edl = Edl {
        segments: vec![
            Seg { start: 0.5, end: 3.0, speed: 1.0 },
            Seg { start: 4.0, end: 8.0, speed: 2.0 },
            Seg { start: 8.5, end: 9.8, speed: 0.5 },
        ],
        crop: Some(NormRect { x: 0.1, y: 0.1, w: 0.8, h: 0.8 }),
        camera: Some(CamXf { x: 0.65, y: 0.6, scale: 0.3 }),
        include_mic: true,
        include_system: false,
        // camera slices: small top-left until src 2.0, default 2.0–6.0,
        // hidden 6.0–8.6, large center 8.6–9.4; mic muted src 5–7s
        camera_ranges: Some(vec![
            TimeRange { start: 0.0, end: 2.0, cam: Some(CamXf { x: 0.05, y: 0.08, scale: 0.22 }) },
            TimeRange { start: 2.0, end: 6.0, cam: None },
            TimeRange { start: 8.6, end: 9.4, cam: Some(CamXf { x: 0.3, y: 0.25, scale: 0.45 }) },
        ]),
        mic_ranges: Some(vec![
            TimeRange { start: 0.0, end: 5.0, cam: None },
            TimeRange { start: 7.0, end: 10.0, cam: None },
        ]),
        system_ranges: None,
    };
    let out = dir.join("export.mp4");
    let path = pitchcap_lib::export::export_core(dir, edl, &out, |f| {
        print!("\r  progress {:>3.0}%", f * 100.0);
    })
    .unwrap();
    println!();

    let dur = probe_duration(Path::new(&path)).unwrap();
    let expected = 2.5 / 1.0 + 4.0 / 2.0 + 1.3 / 0.5;
    println!("  exported {path}: {dur:.2}s (expected ~{expected:.2}s)");
    assert!((dur - expected).abs() < 0.6, "duration mismatch: {dur} vs {expected}");
    let (ow, oh) = probe_dims(Path::new(&path)).unwrap();
    println!("  dims {ow}x{oh} (expected 1024x640)");
    assert_eq!((ow, oh), (1024, 640));
    println!("PIPELINE OK");
}
