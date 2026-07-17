use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::{AppHandle, Emitter};

use crate::devices;
use crate::recorder::ProjectMeta;

#[derive(Debug, Clone, Deserialize)]
pub struct Seg {
    pub start: f64,
    pub end: f64,
    pub speed: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct NormRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CamXf {
    pub x: f64,
    pub y: f64,
    pub scale: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TimeRange {
    pub start: f64,
    pub end: f64,
    /// camera slices only: this slice's transform; None = the EDL's default
    #[serde(default)]
    pub cam: Option<CamXf>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Edl {
    pub segments: Vec<Seg>,
    pub crop: Option<NormRect>,
    /// None = camera layer deleted (or never recorded)
    pub camera: Option<CamXf>,
    pub include_mic: bool,
    pub include_system: bool,
    /// per-layer active intervals in the screen clock; None = the whole duration
    #[serde(default)]
    pub camera_ranges: Option<Vec<TimeRange>>,
    #[serde(default)]
    pub mic_ranges: Option<Vec<TimeRange>>,
    #[serde(default)]
    pub system_ranges: Option<Vec<TimeRange>>,
}

/// `between(t,a,b)+between(t,c,d)…` — true while t falls in any range.
fn enable_expr(ranges: &[TimeRange]) -> String {
    ranges
        .iter()
        .map(|r| format!("between(t,{:.3},{:.3})", r.start, r.end))
        .collect::<Vec<_>>()
        .join("+")
}

/// Gaps of `ranges` within [0, total] — the intervals where a layer is cut.
fn complement(ranges: &[TimeRange], total: f64) -> Vec<TimeRange> {
    let mut sorted = ranges.to_vec();
    sorted.sort_by(|a, b| a.start.partial_cmp(&b.start).unwrap_or(std::cmp::Ordering::Equal));
    let mut out = vec![];
    let mut cursor = 0.0;
    for r in sorted {
        if r.start > cursor + 0.01 {
            out.push(TimeRange { start: cursor, end: r.start, cam: None });
        }
        cursor = cursor.max(r.end);
    }
    if cursor < total - 0.01 {
        out.push(TimeRange { start: cursor, end: total + 1.0, cam: None });
    }
    out
}

fn even(v: f64) -> u32 {
    let r = v.round().max(2.0) as u32;
    r - (r % 2)
}

fn atempo_chain(speed: f64) -> String {
    let mut factors = vec![];
    let mut s = speed.clamp(0.25, 16.0);
    while s > 2.0 {
        factors.push(2.0);
        s /= 2.0;
    }
    while s < 0.5 {
        factors.push(0.5);
        s /= 0.5;
    }
    factors.push(s);
    factors
        .iter()
        .map(|f| format!("atempo={:.6}", f))
        .collect::<Vec<_>>()
        .join(",")
}

pub fn export(app: AppHandle, dir: &Path, edl: Edl, out_path: &Path) -> Result<String, String> {
    export_core(dir, edl, out_path, |frac| {
        let _ = app.emit("export-progress", frac);
    })
}

pub fn export_core(
    dir: &Path,
    edl: Edl,
    out_path: &Path,
    progress: impl Fn(f64),
) -> Result<String, String> {
    let meta: ProjectMeta = serde_json::from_str(
        &std::fs::read_to_string(dir.join("project.json")).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;

    if edl.segments.is_empty() {
        return Err("Nothing to export — the timeline is empty.".into());
    }

    let screen_dur = *meta.durations.get("screen").unwrap_or(&0.0);
    let w = meta.width as f64;
    let h = meta.height as f64;

    // -------- inputs --------
    let mut inputs: Vec<PathBuf> = vec![dir.join(meta.files.get("screen").ok_or("no screen file")?)];
    let mut cam_input: Option<(usize, f64)> = None; // (input index, duration)
    let mut mic_input: Option<(usize, f64)> = None;
    let mut sys_input: Option<(usize, f64)> = None;

    if edl.camera.is_some() {
        if let Some(f) = meta.files.get("camera") {
            cam_input = Some((inputs.len(), *meta.durations.get("camera").unwrap_or(&0.0)));
            inputs.push(dir.join(f));
        }
    }
    if edl.include_mic {
        if let Some(f) = meta.files.get("mic") {
            mic_input = Some((inputs.len(), *meta.durations.get("mic").unwrap_or(&0.0)));
            inputs.push(dir.join(f));
        }
    }
    if edl.include_system {
        if let Some(f) = meta.files.get("system") {
            sys_input = Some((inputs.len(), *meta.durations.get("system").unwrap_or(&0.0)));
            inputs.push(dir.join(f));
        }
    }

    // -------- video graph --------
    let mut graph: Vec<String> = vec![];

    let crop = edl.crop.clone().unwrap_or(NormRect { x: 0.0, y: 0.0, w: 1.0, h: 1.0 });
    let cw = even(crop.w * w);
    let ch = even(crop.h * h);
    let cx = (crop.x * w).round().max(0.0) as u32;
    let cy = (crop.y * h).round().max(0.0) as u32;
    graph.push(format!("[0:v]fps=30,crop={cw}:{ch}:{cx}:{cy},setsar=1[scrbase]"));

    let n = edl.segments.len();

    // Camera composition pieces: the camera track is a list of slices, each
    // with its own transform (or the EDL default). A screen segment may span
    // several slices, so it gets one overlay per (segment × slice) intersection.
    struct Piece {
        xf: CamXf,
        a: f64, // screen-clock interval of this piece
        b: f64,
    }
    let cam_slices: Vec<TimeRange> = match (&edl.camera, cam_input) {
        (Some(_), Some(_)) => match edl.camera_ranges.as_deref() {
            Some(rs) => rs.to_vec(),
            None => vec![TimeRange { start: 0.0, end: screen_dur + 1.0, cam: None }],
        },
        _ => vec![], // camera deleted or not recorded
    };
    let seg_pieces: Vec<Vec<Piece>> = edl
        .segments
        .iter()
        .map(|s| {
            cam_slices
                .iter()
                .filter_map(|r| {
                    let a = r.start.max(s.start);
                    let b = r.end.min(s.end);
                    if b <= a + 0.01 {
                        return None;
                    }
                    let xf = r.cam.clone().or_else(|| edl.camera.clone())?;
                    Some(Piece { xf, a, b })
                })
                .collect()
        })
        .collect();
    let cam_uses: usize = seg_pieces.iter().map(|v| v.len()).sum();

    // split the cropped screen into one branch per segment
    let sc: Vec<String> = (0..n).map(|i| format!("[sc{i}]")).collect();
    if n == 1 {
        graph.push(format!("[scrbase]null{}", sc[0]));
    } else {
        graph.push(format!("[scrbase]split={n}{}", sc.join("")));
    }

    // camera base, end-aligned to the screen clock, split per camera-using segment
    if cam_uses > 0 {
        let (ci, cdur) = cam_input.unwrap();
        let off = screen_dur - cdur;
        let align = if off > 0.01 {
            format!("tpad=start_duration={off:.3}:start_mode=clone,")
        } else if off < -0.01 {
            format!("trim=start={:.3},setpts=PTS-STARTPTS,", -off)
        } else {
            String::new()
        };
        graph.push(format!("[{ci}:v]{align}fps=30[cambase]"));
        let cb: Vec<String> = (0..cam_uses).map(|k| format!("[cb{k}]")).collect();
        if cam_uses == 1 {
            graph.push(format!("[cambase]null{}", cb[0]));
        } else {
            graph.push(format!("[cambase]split={cam_uses}{}", cb.join("")));
        }
    }

    let mut cam_branch = 0usize;
    for (i, s) in edl.segments.iter().enumerate() {
        graph.push(format!(
            "[sc{i}]trim=start={:.3}:end={:.3},setpts=(PTS-STARTPTS)/{:.6}[bg{i}]",
            s.start, s.end, s.speed
        ));
        let pieces = &seg_pieces[i];
        if pieces.is_empty() {
            graph.push(format!("[bg{i}]null[sv{i}]"));
            continue;
        }
        // chain one overlay per piece, each enabled only over its slice window
        let mut cur = format!("bg{i}");
        for (j, p) in pieces.iter().enumerate() {
            let sw = even(p.xf.scale * cw as f64);
            let ox = (p.xf.x * cw as f64).round() as i64;
            let oy = (p.xf.y * ch as f64).round() as i64;
            graph.push(format!(
                "[cb{cam_branch}]trim=start={:.3}:end={:.3},setpts=(PTS-STARTPTS)/{:.6},scale={sw}:-2[cv{cam_branch}]",
                s.start, s.end, s.speed
            ));
            let covers_seg =
                pieces.len() == 1 && (p.a - s.start).abs() < 0.02 && (p.b - s.end).abs() < 0.02;
            let enable = if covers_seg {
                String::new()
            } else {
                // segment-local (sped-up) time window
                format!(
                    ":enable='between(t,{:.3},{:.3})'",
                    (p.a - s.start) / s.speed,
                    (p.b - s.start) / s.speed
                )
            };
            let out = if j == pieces.len() - 1 { format!("sv{i}") } else { format!("ov{i}_{j}") };
            graph.push(format!(
                "[{cur}][cv{cam_branch}]overlay=x={ox}:y={oy}:eof_action=pass{enable}[{out}]"
            ));
            cur = out;
            cam_branch += 1;
        }
    }

    // -------- audio graph --------
    let has_audio = mic_input.is_some() || sys_input.is_some();
    if has_audio {
        let mut mixed: Vec<String> = vec![];
        for (name, inp, ranges) in [
            ("mic", mic_input, edl.mic_ranges.as_deref()),
            ("sys", sys_input, edl.system_ranges.as_deref()),
        ] {
            if let Some((idx, dur)) = inp {
                let off = screen_dur - dur;
                let align = if off > 0.01 {
                    format!("adelay={}:all=1", (off * 1000.0).round() as u64)
                } else if off < -0.01 {
                    format!("atrim=start={:.3},asetpts=PTS-STARTPTS", -off)
                } else {
                    "anull".to_string()
                };
                // mute the layer over the complement of its kept ranges
                let mute = match ranges {
                    Some(rs) => {
                        let gaps = complement(rs, screen_dur);
                        if gaps.is_empty() {
                            String::new()
                        } else {
                            format!(",volume=0:enable='{}'", enable_expr(&gaps))
                        }
                    }
                    None => String::new(),
                };
                graph.push(format!("[{idx}:a]aresample=48000,{align}{mute}[a_{name}]"));
                mixed.push(format!("[a_{name}]"));
            }
        }
        if mixed.len() == 2 {
            graph.push(format!(
                "{}amix=inputs=2:duration=longest:normalize=0[aud]",
                mixed.join("")
            ));
        } else {
            graph.push(format!("{}anull[aud]", mixed[0]));
        }
        let alabels: Vec<String> = (0..n).map(|i| format!("[ac{i}]")).collect();
        if n == 1 {
            graph.push(format!("[aud]anull{}", alabels[0]));
        } else {
            graph.push(format!("[aud]asplit={n}{}", alabels.join("")));
        }
        for (i, s) in edl.segments.iter().enumerate() {
            graph.push(format!(
                "[ac{i}]atrim=start={:.3}:end={:.3},asetpts=PTS-STARTPTS,{}[sa{i}]",
                s.start,
                s.end,
                atempo_chain(s.speed)
            ));
        }
    }

    // -------- concat --------
    let mut cat = String::new();
    for i in 0..n {
        cat.push_str(&format!("[sv{i}]"));
        if has_audio {
            cat.push_str(&format!("[sa{i}]"));
        }
    }
    if has_audio {
        cat.push_str(&format!("concat=n={n}:v=1:a=1[vo][ao]"));
    } else {
        cat.push_str(&format!("concat=n={n}:v=1:a=0[vo]"));
    }
    graph.push(cat);
    graph.push("[vo]format=yuv420p[vout]".into());

    let filtergraph = graph.join(";");

    // -------- run ffmpeg --------
    let out_dur: f64 = edl
        .segments
        .iter()
        .map(|s| (s.end - s.start).max(0.0) / s.speed)
        .sum();

    let ffmpeg = devices::ffmpeg()?;
    let mut cmd = Command::new(ffmpeg);
    cmd.args(["-hide_banner", "-y"]);
    for i in &inputs {
        cmd.arg("-i").arg(i);
    }
    cmd.arg("-filter_complex").arg(&filtergraph);
    cmd.args(["-map", "[vout]"]);
    if has_audio {
        cmd.args(["-map", "[ao]", "-c:a", "aac", "-b:a", "192k"]);
    }
    cmd.args([
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-movflags", "+faststart",
        "-progress", "pipe:1", "-nostats",
    ]);
    cmd.arg(out_path);

    let log_path = dir.join("export.log");
    std::fs::write(&log_path, format!("filtergraph:\n{filtergraph}\n\n")).ok();
    let log_file = std::fs::OpenOptions::new()
        .append(true)
        .create(true)
        .open(&log_path)
        .map_err(|e| e.to_string())?;

    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log_file))
        .spawn()
        .map_err(|e| format!("ffmpeg export failed to start: {e}"))?;

    // drain progress lines inline (stderr already goes to the log file, so no deadlock)
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(v) = line.strip_prefix("out_time_us=") {
                if let Ok(us) = v.trim().parse::<f64>() {
                    let frac = if out_dur > 0.0 { (us / 1e6 / out_dur).clamp(0.0, 1.0) } else { 0.0 };
                    progress(frac);
                }
            }
        }
    }

    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        let tail = std::fs::read_to_string(&log_path)
            .map(|s| s.lines().rev().take(6).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n"))
            .unwrap_or_default();
        return Err(format!("Export failed.\n{tail}"));
    }
    progress(1.0);
    Ok(out_path.to_string_lossy().to_string())
}
