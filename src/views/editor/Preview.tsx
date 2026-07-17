import React, { useEffect, useRef, useState } from "react";
import type { CamLayer, NormRect, ProjectData } from "../../types";

interface Props {
  project: ProjectData;
  urls: { screen: string; camera: string | null; mic: string | null; system: string | null };
  refs: {
    screenV: React.RefObject<HTMLVideoElement>;
    camV: React.RefObject<HTMLVideoElement>;
    micA: React.RefObject<HTMLAudioElement>;
    sysA: React.RefObject<HTMLAudioElement>;
  };
  crop: NormRect | null;
  cropMode: boolean;
  onCropCommit: (r: NormRect | null) => void;
  onCropCancel: () => void;
  camera: CamLayer;
  onCameraChange: (c: CamLayer) => void;
  onCameraDragStart: () => void;
  cameraSelected: boolean;
  onCameraSelect: (sel: boolean) => void;
  /** playback engine dims the camera through this ref when its layer is cut at the playhead */
  camWrapRef: React.RefObject<HTMLDivElement>;
}

const FULL: NormRect = { x: 0, y: 0, w: 1, h: 1 };

export default function Preview({
  project,
  urls,
  refs,
  crop,
  cropMode,
  onCropCommit,
  onCropCancel,
  camera,
  onCameraChange,
  onCameraDragStart,
  cameraSelected,
  onCameraSelect,
  camWrapRef,
}: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<NormRect>(crop ?? FULL);
  useEffect(() => {
    if (cropMode) setDraft(crop ?? FULL);
  }, [cropMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = cropMode ? FULL : crop ?? FULL; // crop mode shows the full frame
  const aspect =
    project.meta.width > 0
      ? (active.w * project.meta.width) / (active.h * project.meta.height)
      : 16 / 9;

  // size the stage to letterbox-fit the container at the exact video aspect —
  // pure-CSS max-width/max-height clamping distorts once one axis clamps
  const [fitSize, setFitSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const update = () => {
      const cs = getComputedStyle(el);
      const cw = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const ch = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      if (cw <= 0 || ch <= 0) return;
      let w = cw;
      let h = w / aspect;
      if (h > ch) {
        h = ch;
        w = h * aspect;
      }
      setFitSize({ w: Math.round(w), h: Math.round(h) });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [aspect]);

  // ----- camera drag/resize -----
  const dragState = useRef<{
    mode: "move" | "nw" | "ne" | "sw" | "se";
    startX: number;
    startY: number;
    orig: CamLayer;
  } | null>(null);

  const onCamPointerDown = (e: React.PointerEvent, mode: "move" | "nw" | "ne" | "sw" | "se") => {
    e.stopPropagation();
    e.preventDefault();
    onCameraSelect(true);
    onCameraDragStart();
    dragState.current = { mode, startX: e.clientX, startY: e.clientY, orig: { ...camera } };
    const onMove = (ev: PointerEvent) => {
      const st = dragState.current;
      const stage = stageRef.current;
      if (!st || !stage) return;
      const r = stage.getBoundingClientRect();
      const dx = (ev.clientX - st.startX) / r.width;
      const dy = (ev.clientY - st.startY) / r.height;
      const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
      if (st.mode === "move") {
        onCameraChange({
          ...st.orig,
          x: clamp(st.orig.x + dx, -0.2, 0.95),
          y: clamp(st.orig.y + dy, -0.2, 0.95),
        });
      } else {
        // corner resize: the opposite corner stays pinned
        const flipX = st.mode.includes("w") ? -1 : 1;
        const scale = clamp(st.orig.scale + dx * flipX, 0.06, 0.9);
        let { x, y } = st.orig;
        if (st.mode.includes("w")) x = st.orig.x + (st.orig.scale - scale);
        if (st.mode.includes("n")) {
          const v = refs.camV.current;
          const aspect = v && v.videoWidth ? v.videoWidth / v.videoHeight : 16 / 9;
          const hNorm = (s: number) => (s * r.width) / aspect / r.height;
          y = st.orig.y + (hNorm(st.orig.scale) - hNorm(scale));
        }
        onCameraChange({ ...st.orig, x, y, scale });
      }
    };
    const onUp = () => {
      dragState.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ----- crop rect drag -----
  const cropDrag = useRef<{ handle: string; startX: number; startY: number; orig: NormRect } | null>(
    null
  );
  const onCropPointerDown = (e: React.PointerEvent, handle: string) => {
    e.stopPropagation();
    e.preventDefault();
    cropDrag.current = { handle, startX: e.clientX, startY: e.clientY, orig: { ...draft } };
    const onMove = (ev: PointerEvent) => {
      const st = cropDrag.current;
      const stage = stageRef.current;
      if (!st || !stage) return;
      const r = stage.getBoundingClientRect();
      const dx = (ev.clientX - st.startX) / r.width;
      const dy = (ev.clientY - st.startY) / r.height;
      const o = st.orig;
      let { x, y, w, h } = o;
      const minS = 0.1;
      const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);
      if (st.handle === "move") {
        x = clamp(o.x + dx, 0, 1 - o.w);
        y = clamp(o.y + dy, 0, 1 - o.h);
      } else {
        if (st.handle.includes("w")) {
          const nx = clamp(o.x + dx, 0, o.x + o.w - minS);
          w = o.w + (o.x - nx);
          x = nx;
        }
        if (st.handle.includes("e")) w = clamp(o.w + dx, minS, 1 - o.x);
        if (st.handle.includes("n")) {
          const ny = clamp(o.y + dy, 0, o.y + o.h - minS);
          h = o.h + (o.y - ny);
          y = ny;
        }
        if (st.handle.includes("s")) h = clamp(o.h + dy, minS, 1 - o.y);
      }
      setDraft({ x, y, w, h });
    };
    const onUp = () => {
      cropDrag.current = null;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  return (
    <div className="preview-wrap" ref={wrapRef}>
      <div
        className="stage"
        ref={stageRef}
        style={fitSize ? { width: fitSize.w, height: fitSize.h } : { visibility: "hidden" }}
        onPointerDown={() => onCameraSelect(false)}
      >
        <div className="screen-clip">
          <video
            ref={refs.screenV}
            src={urls.screen}
            muted
            playsInline
            preload="auto"
            style={{
              position: "absolute",
              width: `${100 / active.w}%`,
              height: `${100 / active.h}%`,
              left: `${(-active.x / active.w) * 100}%`,
              top: `${(-active.y / active.h) * 100}%`,
              objectFit: "fill",
            }}
          />
        </div>

        {urls.camera && !camera.deleted && !cropMode && (
          <div
            ref={camWrapRef}
            className={`cam-layer ${cameraSelected ? "selected" : ""}`}
            style={{
              left: `${camera.x * 100}%`,
              top: `${camera.y * 100}%`,
              width: `${camera.scale * 100}%`,
            }}
            onPointerDown={(e) => onCamPointerDown(e, "move")}
          >
            <video ref={refs.camV} src={urls.camera} muted playsInline preload="auto" />
            <button
              className="cam-delete"
              title="Delete camera layer"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                onCameraDragStart();
                onCameraChange({ ...camera, deleted: true });
                onCameraSelect(false);
              }}
            >
              ✕
            </button>
            {(["nw", "ne", "sw", "se"] as const).map((c) => (
              <div
                key={c}
                className={`cam-h cam-h-${c}`}
                title="Resize"
                onPointerDown={(e) => onCamPointerDown(e, c)}
              />
            ))}
          </div>
        )}
        {/* keep the camera video mounted (hidden) so playback stays warm when layer is off-screen */}
        {urls.camera && (camera.deleted || cropMode) && (
          <video
            ref={refs.camV}
            src={urls.camera}
            muted
            playsInline
            preload="auto"
            style={{ display: "none" }}
          />
        )}

        {cropMode && (
          <div className="crop-overlay">
            <div
              className="crop-rect"
              style={{
                left: `${draft.x * 100}%`,
                top: `${draft.y * 100}%`,
                width: `${draft.w * 100}%`,
                height: `${draft.h * 100}%`,
              }}
              onPointerDown={(e) => onCropPointerDown(e, "move")}
            >
              {["nw", "n", "ne", "e", "se", "s", "sw", "w"].map((h) => (
                <div
                  key={h}
                  className={`crop-handle crop-${h}`}
                  onPointerDown={(e) => onCropPointerDown(e, h)}
                />
              ))}
            </div>
            <div className="crop-actions">
              <button className="btn" onClick={onCropCancel}>
                Cancel
              </button>
              <button className="btn" onClick={() => onCropCommit(null)}>
                Clear crop
              </button>
              <button
                className="btn primary"
                onClick={() =>
                  onCropCommit(
                    draft.x < 0.005 && draft.y < 0.005 && draft.w > 0.995 && draft.h > 0.995
                      ? null
                      : draft
                  )
                }
              >
                Apply
              </button>
            </div>
          </div>
        )}
      </div>

      {urls.mic && <audio ref={refs.micA} src={urls.mic} preload="auto" />}
      {urls.system && <audio ref={refs.sysA} src={urls.system} preload="auto" />}
    </div>
  );
}
