import { useEffect, useMemo, useRef, useState } from "react";
import { cancelSelection, getDevices, startRecording } from "../ipc";
import type { DeviceInfo, Region } from "../types";

interface Drag {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const toRegion = (d: Drag): Region => ({
  x: Math.min(d.x0, d.x1),
  y: Math.min(d.y0, d.y1),
  w: Math.abs(d.x1 - d.x0),
  h: Math.abs(d.y1 - d.y0),
});

export default function Overlay() {
  const [devices, setDevices] = useState<DeviceInfo | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [done, setDone] = useState(false);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [camOn, setCamOn] = useState(true);
  const [camName, setCamName] = useState<string | null>(null);
  const [micOn, setMicOn] = useState(true);
  const [micName, setMicName] = useState<string | null>(null);
  const [sysOn, setSysOn] = useState(false);

  useEffect(() => {
    getDevices()
      .then((d) => {
        setDevices(d);
        const cam =
          d.cameras.find((c) => !c.name.includes("Desk View") && c.name.includes("MacBook")) ??
          d.cameras.find((c) => !c.name.includes("Desk View")) ??
          d.cameras[0];
        setCamName(cam ? cam.name : null);
        if (!cam) setCamOn(false);
        const mic =
          d.mics.find((m) => m.name.includes("MacBook")) ??
          d.mics.find((m) => m.name.toLowerCase().includes("microphone")) ??
          d.mics[0];
        setMicName(mic ? mic.name : null);
        if (!mic) setMicOn(false);
      })
      .catch((e) => setErr(String(e)));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const region = drag ? toRegion(drag) : null;
  const valid = region && region.w >= 40 && region.h >= 40;

  const start = async () => {
    if (!valid || !region || starting) return;
    setStarting(true);
    try {
      await startRecording({
        region: {
          x: Math.round(region.x),
          y: Math.round(region.y),
          w: Math.round(region.w),
          h: Math.round(region.h),
        },
        camera: camOn && camName !== null ? camName : null,
        mic: micOn && micName !== null ? micName : null,
        system: sysOn && devices?.loopback ? devices.loopback.name : null,
      });
    } catch (e) {
      setErr(String(e));
      setStarting(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter" && done) start();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // position the control panel near the selection, clamped on-screen
  const panelStyle = useMemo(() => {
    if (!region) return {};
    const pw = 380;
    const left = Math.min(Math.max(region.x + region.w / 2 - pw / 2, 12), window.innerWidth - pw - 12);
    let top = region.y + region.h + 14;
    if (top + 190 > window.innerHeight) top = Math.max(region.y - 200, 12);
    return { left, top, width: pw };
  }, [region ? `${region.x},${region.y},${region.w},${region.h}` : ""]);

  return (
    <div
      className="overlay-root"
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest(".sel-panel")) return;
        setDone(false);
        setDrag({ x0: e.clientX, y0: e.clientY, x1: e.clientX, y1: e.clientY });
      }}
      onMouseMove={(e) => {
        if (drag && !done) setDrag({ ...drag, x1: e.clientX, y1: e.clientY });
      }}
      onMouseUp={() => {
        if (drag && !done) {
          if (valid) setDone(true);
          else setDrag(null);
        }
      }}
    >
      {!region && (
        <div className="sel-hint">
          Drag to select a region to record &nbsp;·&nbsp; <kbd>Esc</kbd> to cancel
        </div>
      )}
      {region && (
        <div
          className="sel-rect"
          style={{ left: region.x, top: region.y, width: region.w, height: region.h }}
        >
          <div className="sel-dims">
            {Math.round(region.w)} × {Math.round(region.h)}
          </div>
        </div>
      )}
      {done && valid && devices && (
        <div className="sel-panel" style={panelStyle} onMouseDown={(e) => e.stopPropagation()}>
          <div className="sel-row">
            <label className={devices.cameras.length === 0 ? "disabled" : ""}>
              <input
                type="checkbox"
                checked={camOn}
                disabled={devices.cameras.length === 0}
                onChange={(e) => setCamOn(e.target.checked)}
              />
              📷 Camera
            </label>
            <select
              disabled={!camOn || devices.cameras.length === 0}
              value={camName ?? undefined}
              onChange={(e) => setCamName(e.target.value)}
            >
              {devices.cameras.map((c) => (
                <option key={c.name} value={c.name}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
          <div className="sel-row">
            <label className={devices.mics.length === 0 ? "disabled" : ""}>
              <input
                type="checkbox"
                checked={micOn}
                disabled={devices.mics.length === 0}
                onChange={(e) => setMicOn(e.target.checked)}
              />
              🎙️ Microphone
            </label>
            <select
              disabled={!micOn || devices.mics.length === 0}
              value={micName ?? undefined}
              onChange={(e) => setMicName(e.target.value)}
            >
              {devices.mics.map((m) => (
                <option key={m.name} value={m.name}>
                  {m.name}
                </option>
              ))}
            </select>
          </div>
          <div className="sel-row">
            <label
              className={!devices.loopback ? "disabled" : ""}
              title={
                devices.loopback
                  ? devices.loopback.name
                  : "System audio needs a loopback device — install BlackHole (brew install blackhole-2ch)"
              }
            >
              <input
                type="checkbox"
                checked={sysOn}
                disabled={!devices.loopback}
                onChange={(e) => setSysOn(e.target.checked)}
              />
              🔊 System audio
              {!devices.loopback && <span className="hint"> (needs BlackHole)</span>}
            </label>
          </div>
          {err && <div className="error small">{err}</div>}
          <div className="sel-actions">
            <button className="btn" onClick={() => cancelSelection()}>
              Cancel
            </button>
            <button className="btn" onClick={() => setDrag(null)}>
              Redo
            </button>
            <button className="btn primary" disabled={starting} onClick={start}>
              {starting ? "Starting…" : "⏺ Start Recording"}
            </button>
          </div>
        </div>
      )}
      {err && !done && <div className="sel-hint error">{err}</div>}
    </div>
  );
}
