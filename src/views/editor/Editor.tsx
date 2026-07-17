import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { save } from "@tauri-apps/plugin-dialog";
import {
  discardProject,
  exportVideo,
  fileUrl,
  getProject,
  revealInFinder,
  startSelection,
  transcribeProject,
} from "../../ipc";
import type { CamLayer, NormRect, ProjectData, Word } from "../../types";
import {
  LayerKey,
  Layers,
  Segment,
  deleteSegment,
  fmtTime,
  inRanges,
  outDuration,
  outToSrc,
  rangeIndexAt,
  rangesAreFull,
  removeSrcRange,
  setSegmentSpeed,
  splitAtSrc,
  splitRangesAt,
  srcToOut,
  segStarts,
} from "../../model";
import Preview from "./Preview";
import Timeline from "./Timeline";
import Transcript from "./Transcript";

interface Snapshot {
  segments: Segment[];
  crop: NormRect | null;
  camera: CamLayer;
  layers: Layers;
}

const cloneLayers = (l: Layers): Layers => ({
  camera: l.camera.map((r) => ({ ...r })),
  mic: l.mic.map((r) => ({ ...r })),
  system: l.system.map((r) => ({ ...r })),
});

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

export default function Editor() {
  const [project, setProject] = useState<ProjectData | null>(null);
  const [loading, setLoading] = useState(true);

  const [segments, setSegments] = useState<Segment[]>([]);
  const [crop, setCrop] = useState<NormRect | null>(null);
  const [camera, setCamera] = useState<CamLayer>({ x: 0.66, y: 0.62, scale: 0.28, deleted: false });
  const [layers, setLayers] = useState<Layers>({ camera: [], mic: [], system: [] });
  const [cameraSelected, setCameraSelected] = useState(false);
  const [selectedSeg, setSelectedSeg] = useState<number | null>(null);
  const [selLayer, setSelLayer] = useState<{ layer: LayerKey; idx: number } | null>(null);
  const [cropMode, setCropMode] = useState(false);
  const [zoom, setZoom] = useState(60); // px per output second

  const [words, setWords] = useState<Word[] | null>(null);
  const [sttState, setSttState] = useState<"idle" | "running" | "done" | "error">("idle");
  const [sttError, setSttError] = useState<string | null>(null);

  const [playing, setPlaying] = useState(false);
  const playheadRef = useRef(0); // output-timeline seconds, mutated at 60fps
  const segIdxRef = useRef(0);
  // segment currently under the playhead — drives the per-clip camera transform
  const [curSeg, setCurSeg] = useState(0);
  const curSegRef = useRef(0);
  const segmentsRef = useRef<Segment[]>([]);
  segmentsRef.current = segments;
  const layersRef = useRef<Layers>(layers);
  layersRef.current = layers;
  const selLayerRef = useRef<{ layer: LayerKey; idx: number } | null>(null);
  selLayerRef.current = selLayer;

  // Camera position is tied to the camera-track slice covering the playhead
  // (or the selected slice while paused). -1 = playhead in a deleted span.
  const [curCamRange, setCurCamRange] = useState(0);
  const curCamRangeRef = useRef(0);
  const dragCamRangeRef = useRef<number>(-1); // slice pinned at camera-drag start
  const updateCamRange = useCallback((src: number) => {
    const idx = rangeIndexAt(layersRef.current.camera, src);
    curCamRangeRef.current = idx;
    setCurCamRange(idx);
  }, []);
  const selectedCamSlice =
    !playing && selLayer?.layer === "camera" ? selLayer.idx : null;
  const activeCamRange = selectedCamSlice ?? curCamRange;
  // changes only when cut timing changes (not on per-clip camera edits)
  const segTimingKey = segments.map((s) => `${s.start},${s.end},${s.speed}`).join("|");

  const [exportState, setExportState] = useState<{
    running: boolean;
    frac: number;
    result?: string;
    error?: string;
  } | null>(null);

  const undoStack = useRef<Snapshot[]>([]);
  const [closePrompt, setClosePrompt] = useState(false);
  const hasProjectRef = useRef(false);

  const screenV = useRef<HTMLVideoElement>(null);
  const camV = useRef<HTMLVideoElement>(null);
  const micA = useRef<HTMLAudioElement>(null);
  const sysA = useRef<HTMLAudioElement>(null);

  // ---------- project load ----------
  useEffect(() => {
    getProject()
      .then((p) => {
        setProject(p);
        if (p) {
          const dur = p.meta.durations["screen"] ?? 0;
          setSegments([{ start: 0, end: dur, speed: 1 }]);
          if (!p.paths["camera"]) setCamera((c) => ({ ...c, deleted: true }));
          const full = (k: string) => (p.paths[k] ? [{ start: 0, end: dur }] : []);
          setLayers({ camera: full("camera"), mic: full("mic"), system: full("system") });
        }
      })
      .finally(() => setLoading(false));
  }, []);

  hasProjectRef.current = !!project;

  // closing the editor asks whether to keep or destroy the recording
  useEffect(() => {
    const win = getCurrentWindow();
    const unlisten = win.onCloseRequested((e) => {
      if (!hasProjectRef.current) return; // nothing loaded — just close
      e.preventDefault();
      setPlaying(false);
      setClosePrompt(true);
    });
    return () => {
      unlisten.then((f) => f());
    };
  }, []);

  const screenDur = project?.meta.durations["screen"] ?? 0;
  const offsets = useMemo(() => {
    // captures all stop together → end-align every source to the screen clock
    const d = project?.meta.durations ?? {};
    const off = (k: string) => (d[k] !== undefined ? screenDur - d[k] : 0);
    return { camera: off("camera"), mic: off("mic"), system: off("system") };
  }, [project, screenDur]);

  // ---------- transcription ----------
  useEffect(() => {
    if (!project || !project.paths["mic"] || sttState !== "idle") return;
    setSttState("running");
    transcribeProject()
      .then((raw) => {
        // shift word times from mic clock into the master (screen) clock
        setWords(
          raw.map((w) => ({ ...w, start: w.start + offsets.mic, end: w.end + offsets.mic }))
        );
        setSttState("done");
      })
      .catch((e) => {
        setSttError(String(e));
        setSttState("error");
      });
  }, [project, offsets.mic, sttState]);

  // ---------- undo ----------
  const pushUndo = useCallback(() => {
    undoStack.current.push({
      segments: segments.map((s) => ({ ...s })),
      crop: crop ? { ...crop } : null,
      camera: { ...camera },
      layers: cloneLayers(layers),
    });
    if (undoStack.current.length > 100) undoStack.current.shift();
  }, [segments, crop, camera, layers]);

  const undo = useCallback(() => {
    const snap = undoStack.current.pop();
    if (!snap) return;
    setSegments(snap.segments);
    setCrop(snap.crop);
    setCamera(snap.camera);
    setLayers(snap.layers);
    setSelectedSeg(null);
    setSelLayer(null);
  }, []);

  // ---------- playback engine ----------
  const outDur = outDuration(segments);

  const camWrapRef = useRef<HTMLDivElement>(null);

  const syncMedia = useCallback(
    (src: number, speed: number, shouldPlay: boolean) => {
      const set = (
        el: HTMLMediaElement | null,
        t: number,
        dur: number | undefined,
        active: boolean
      ) => {
        if (!el || dur === undefined) return;
        const inRange = t >= 0 && t < dur;
        // Write element properties only when they actually changed: re-assigning
        // playbackRate each frame resets WebKit's pitch-corrector (audible
        // crackle), and stacking seeks while one is in flight causes stutter.
        const target = Math.min(Math.max(t, 0), Math.max(dur - 0.01, 0));
        const playingNow = shouldPlay && inRange && active;
        const drift = Math.abs(el.currentTime - target);
        if (!el.seeking && (playingNow ? drift > 0.25 : drift > 0.05)) {
          el.currentTime = target;
        }
        if (Math.abs(el.playbackRate - speed) > 0.001) {
          el.playbackRate = speed;
        }
        if (playingNow) {
          if (el.paused) el.play().catch(() => {});
        } else if (!el.paused) {
          el.pause();
        }
      };
      const d = project?.meta.durations ?? {};
      const camActive = !camera.deleted && inRanges(layers.camera, src);
      // dim (not hide) the camera in its cut spans so it stays grabbable while editing
      if (camWrapRef.current) {
        camWrapRef.current.style.opacity = camActive ? "1" : "0.15";
      }
      set(camV.current, src - offsets.camera, d["camera"], camActive);
      set(micA.current, src - offsets.mic, d["mic"], inRanges(layers.mic, src));
      set(sysA.current, src - offsets.system, d["system"], inRanges(layers.system, src));
    },
    [project, offsets, camera.deleted, layers]
  );

  const seekOut = useCallback(
    (t: number) => {
      const pos = outToSrc(segments, Math.min(Math.max(t, 0), outDur));
      if (!pos) return;
      playheadRef.current = Math.min(Math.max(t, 0), outDur);
      segIdxRef.current = pos.seg;
      curSegRef.current = pos.seg;
      setCurSeg(pos.seg);
      updateCamRange(pos.src);
      const v = screenV.current;
      if (v) {
        v.currentTime = pos.src;
        v.playbackRate = pos.speed;
      }
      syncMedia(pos.src, pos.speed, playing);
    },
    [segments, outDur, syncMedia, playing]
  );

  // keep media state consistent with play/pause + drive the output clock
  useEffect(() => {
    const v = screenV.current;
    if (!v) return;
    if (!playing) {
      v.pause();
      const seg = segmentsRef.current[segIdxRef.current];
      syncMedia(v.currentTime, seg?.speed ?? 1, false);
      return;
    }
    // read via ref so per-clip camera edits don't restart the loop (timing key gates deps)
    const segs = segmentsRef.current;
    let raf = 0;
    const starts = segStarts(segs);
    v.playbackRate = segs[segIdxRef.current]?.speed ?? 1;
    v.play().catch(() => {});
    syncMedia(v.currentTime, segs[segIdxRef.current]?.speed ?? 1, true);
    const tick = () => {
      const seg = segs[segIdxRef.current];
      if (!seg) {
        setPlaying(false);
        return;
      }
      if (v.currentTime >= seg.end - 0.02 || v.ended) {
        if (segIdxRef.current + 1 < segs.length) {
          segIdxRef.current += 1;
          const next = segs[segIdxRef.current];
          v.currentTime = next.start;
          v.playbackRate = next.speed;
          syncMedia(next.start, next.speed, true);
        } else {
          playheadRef.current = outDur;
          setPlaying(false);
          return;
        }
      }
      curSegRef.current = segIdxRef.current;
      setCurSeg(segIdxRef.current);
      updateCamRange(v.currentTime);
      const cur = segs[segIdxRef.current];
      playheadRef.current =
        starts[segIdxRef.current] + (Math.max(v.currentTime - cur.start, 0)) / cur.speed;
      // drift-correct secondary media
      syncMedia(v.currentTime, cur.speed, true);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, segTimingKey, syncMedia, outDur]);

  // after cuts change, re-anchor the playhead into the new segment list
  useEffect(() => {
    seekOut(Math.min(playheadRef.current, outDuration(segmentsRef.current)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segTimingKey]);

  // camera-slice edits (split/delete) can change which slice covers the playhead
  useEffect(() => {
    const v = screenV.current;
    if (v) updateCamRange(v.currentTime);
  }, [layers, updateCamRange]);

  // ---------- edit operations ----------
  const doSplit = useCallback(() => {
    const pos = outToSrc(segments, playheadRef.current);
    if (!pos) return;
    pushUndo();
    if (selLayer) {
      // split just the selected layer's range at the playhead
      setLayers((l) => ({ ...l, [selLayer.layer]: splitRangesAt(l[selLayer.layer], pos.src) }));
    } else {
      setSegments(splitAtSrc(segments, pos.src));
    }
  }, [segments, selLayer, pushUndo]);

  const doDelete = useCallback(() => {
    // a selected layer slice is more specific than the whole camera box
    if (!selLayer && cameraSelected) {
      pushUndo();
      setCamera((c) => ({ ...c, deleted: true }));
      setCameraSelected(false);
      return;
    }
    if (selLayer) {
      pushUndo();
      setLayers((l) => ({
        ...l,
        [selLayer.layer]: l[selLayer.layer].filter((_, i) => i !== selLayer.idx),
      }));
      setSelLayer(null);
      return;
    }
    if (selectedSeg !== null && segments.length > 1) {
      pushUndo();
      setSegments(deleteSegment(segments, selectedSeg));
      setSelectedSeg(null);
    }
  }, [cameraSelected, selLayer, selectedSeg, segments, pushUndo]);

  const cutSrcRange = useCallback(
    (a: number, b: number) => {
      pushUndo();
      setSegments((segs) => removeSrcRange(segs, a, b));
      setSelectedSeg(null);
    },
    [pushUndo]
  );

  const changeSpeed = useCallback(
    (speed: number) => {
      if (selectedSeg === null) return;
      pushUndo();
      setSegments((segs) => setSegmentSpeed(segs, selectedSeg, speed));
    },
    [selectedSeg, pushUndo]
  );

  // ---------- keyboard ----------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (e.key === " ") {
        e.preventDefault();
        setPlaying((p) => !p);
      } else if (e.key === "s" && !e.metaKey) {
        doSplit();
      } else if (e.key === "Backspace" || e.key === "Delete") {
        doDelete();
      } else if (e.key === "z" && e.metaKey) {
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [doSplit, doDelete, undo]);

  // ---------- export ----------
  const doExport = useCallback(async () => {
    if (!project) return;
    const path = await save({
      defaultPath: `${project.meta.id}.mp4`,
      filters: [{ name: "MP4 video", extensions: ["mp4"] }],
    });
    if (!path) return;
    setExportState({ running: true, frac: 0 });
    const unlisten = await listen<number>("export-progress", (ev) => {
      setExportState((s) => (s && s.running ? { ...s, frac: ev.payload } : s));
    });
    try {
      const audioRanges = (k: LayerKey) =>
        rangesAreFull(layers[k], screenDur)
          ? null
          : layers[k].map((r) => ({ start: r.start, end: r.end }));
      // camera slices must also be sent when any slice carries its own transform
      const camRanges =
        rangesAreFull(layers.camera, screenDur) && !layers.camera.some((r) => r.cam)
          ? null
          : layers.camera.map((r) => ({ start: r.start, end: r.end, cam: r.cam ?? null }));
      const out = await exportVideo(
        {
          segments: segments.map((s) => ({ start: s.start, end: s.end, speed: s.speed })),
          crop,
          camera:
            !camera.deleted && project.paths["camera"]
              ? { x: camera.x, y: camera.y, scale: camera.scale }
              : null,
          include_mic: !!project.paths["mic"],
          include_system: !!project.paths["system"],
          camera_ranges: camRanges,
          mic_ranges: audioRanges("mic"),
          system_ranges: audioRanges("system"),
        },
        path
      );
      setExportState({ running: false, frac: 1, result: out });
    } catch (e) {
      setExportState({ running: false, frac: 0, error: String(e) });
    } finally {
      unlisten();
    }
  }, [project, segments, crop, camera, layers, screenDur]);

  // ---------- render ----------
  if (loading) return <div className="editor-empty">Loading…</div>;
  if (!project)
    return (
      <div className="editor-empty">
        <p>No recording yet.</p>
        <button className="btn primary" onClick={() => startSelection()}>
          ⏺ New Recording
        </button>
      </div>
    );

  const selSpeed = selectedSeg !== null ? segments[selectedSeg]?.speed ?? 1 : 1;

  return (
    <div className="editor">
      <div className="toolbar">
        <button className="btn icon" title="Play/Pause (Space)" onClick={() => setPlaying((p) => !p)}>
          {playing ? "⏸" : "▶"}
        </button>
        <TimeLabel playheadRef={playheadRef} total={outDur} />
        <div className="toolbar-sep" />
        <button className="btn" title="Split at playhead (S)" onClick={doSplit}>
          ✂ Split
        </button>
        <button
          className="btn"
          title="Delete selected (⌫)"
          disabled={selectedSeg === null && !cameraSelected && !selLayer}
          onClick={doDelete}
        >
          🗑 Delete
        </button>
        <label className="speed-label">
          Speed
          <select
            disabled={selectedSeg === null}
            value={selSpeed}
            onChange={(e) => changeSpeed(Number(e.target.value))}
          >
            {SPEEDS.map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
        </label>
        <button
          className={`btn ${cropMode ? "active" : ""}`}
          title="Crop the screen recording"
          onClick={() => setCropMode((c) => !c)}
        >
          ⛶ Crop
        </button>
        <button className="btn" title="Undo (⌘Z)" onClick={undo}>
          ↩ Undo
        </button>
        <div className="toolbar-sep" />
        <label className="speed-label">
          Zoom
          <input
            type="range"
            min={12}
            max={300}
            value={zoom}
            onChange={(e) => setZoom(Number(e.target.value))}
          />
        </label>
        <div className="toolbar-spacer" />
        <button className="btn record" onClick={() => startSelection()}>
          <span className="rec-dot" /> Start Recording
        </button>
        <button className="btn primary" onClick={doExport} disabled={exportState?.running}>
          ⬆ Export
        </button>
      </div>

      <div className="editor-main">
        <Preview
          project={project}
          urls={{
            screen: fileUrl(project.paths["screen"]),
            camera: project.paths["camera"] ? fileUrl(project.paths["camera"]) : null,
            mic: project.paths["mic"] ? fileUrl(project.paths["mic"]) : null,
            system: project.paths["system"] ? fileUrl(project.paths["system"]) : null,
          }}
          refs={{ screenV, camV, micA, sysA }}
          crop={crop}
          cropMode={cropMode}
          onCropCommit={(r) => {
            pushUndo();
            setCrop(r);
            setCropMode(false);
          }}
          onCropCancel={() => setCropMode(false)}
          camera={{
            ...(layers.camera[activeCamRange]?.cam ?? {
              x: camera.x,
              y: camera.y,
              scale: camera.scale,
            }),
            deleted: camera.deleted,
          }}
          onCameraChange={(next) => {
            if (next.deleted !== camera.deleted) {
              setCamera((c) => ({ ...c, deleted: next.deleted }));
              return;
            }
            const xf = { x: next.x, y: next.y, scale: next.scale };
            const target = dragCamRangeRef.current;
            if (target < 0) {
              // playhead in a deleted camera span — edit the default position
              setCamera((c) => ({ ...c, ...xf }));
              return;
            }
            // tie the position to the camera slice the drag started on
            setLayers((l) => ({
              ...l,
              camera: l.camera.map((r, i) => (i === target ? { ...r, cam: xf } : r)),
            }));
          }}
          onCameraDragStart={() => {
            const sel = selLayerRef.current;
            dragCamRangeRef.current =
              !playing && sel?.layer === "camera" ? sel.idx : curCamRangeRef.current;
            pushUndo();
          }}
          cameraSelected={cameraSelected}
          onCameraSelect={(sel) => {
            setCameraSelected(sel);
            // keep a selected camera slice — it's the reposition target
            if (sel) setSelLayer((l) => (l?.layer === "camera" ? l : null));
          }}
          camWrapRef={camWrapRef}
        />
        <Transcript
          words={words}
          state={sttState}
          error={sttError}
          segments={segments}
          onSeekSrc={(src) => {
            const out = srcToOut(segments, src);
            if (out !== null) seekOut(out);
          }}
          onCutRange={cutSrcRange}
        />
      </div>

      <Timeline
        segments={segments}
        words={words}
        zoom={zoom}
        playheadRef={playheadRef}
        playing={playing}
        outDur={outDur}
        hasCamera={!!project.paths["camera"] && !camera.deleted}
        hasMic={!!project.paths["mic"]}
        hasSystem={!!project.paths["system"]}
        layers={layers}
        selLayer={selLayer}
        onSelectLayerRange={(layer, idx) => {
          setSelLayer({ layer, idx });
          setSelectedSeg(null);
          setCameraSelected(false);
        }}
        selectedSeg={selectedSeg}
        onSelectSeg={(i) => {
          setSelectedSeg(i);
          setCameraSelected(false);
          setSelLayer(null);
        }}
        onSeek={seekOut}
        onSegmentsCommit={(next) => {
          pushUndo();
          setSegments(next);
        }}
        onRestoreCamera={
          camera.deleted && project.paths["camera"]
            ? () => {
                pushUndo();
                setCamera((c) => ({ ...c, deleted: false }));
              }
            : undefined
        }
      />

      {closePrompt && (
        <div className="modal-backdrop">
          <div className="modal">
            <h3>Keep this recording?</h3>
            <p className="muted small">
              Keep it to reopen later from the menu bar, or discard to delete the recording files
              ({project.meta.id}) permanently.
            </p>
            <div className="sel-actions">
              <button className="btn" onClick={() => setClosePrompt(false)}>
                Cancel
              </button>
              <button
                className="btn danger"
                onClick={async () => {
                  await discardProject().catch(() => {});
                  getCurrentWindow().destroy();
                }}
              >
                Discard
              </button>
              <button className="btn primary" onClick={() => getCurrentWindow().destroy()}>
                Keep &amp; Close
              </button>
            </div>
          </div>
        </div>
      )}

      {exportState && (
        <div className="modal-backdrop">
          <div className="modal">
            {exportState.running && (
              <>
                <h3>Exporting…</h3>
                <div className="progress">
                  <div className="progress-bar" style={{ width: `${exportState.frac * 100}%` }} />
                </div>
                <p className="muted small">{Math.round(exportState.frac * 100)}%</p>
              </>
            )}
            {exportState.result && (
              <>
                <h3>Export complete</h3>
                <p className="muted small">{exportState.result}</p>
                <div className="sel-actions">
                  <button className="btn" onClick={() => setExportState(null)}>
                    Close
                  </button>
                  <button
                    className="btn primary"
                    onClick={() => revealInFinder(exportState.result!)}
                  >
                    Reveal in Finder
                  </button>
                </div>
              </>
            )}
            {exportState.error && (
              <>
                <h3>Export failed</h3>
                <pre className="error small">{exportState.error}</pre>
                <div className="sel-actions">
                  <button className="btn" onClick={() => setExportState(null)}>
                    Close
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function TimeLabel({
  playheadRef,
  total,
}: {
  playheadRef: React.MutableRefObject<number>;
  total: number;
}) {
  const [, force] = useState(0);
  useEffect(() => {
    const t = setInterval(() => force((n) => n + 1), 100);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="time-label">
      {fmtTime(playheadRef.current)} <span className="muted">/ {fmtTime(total)}</span>
    </span>
  );
}
