import React, { useEffect, useMemo, useRef, useState } from "react";
import type { Word } from "../../types";
import { LayerKey, Layers, Segment, segOutLen, segStarts, srcToOut } from "../../model";

interface Props {
  segments: Segment[];
  words: Word[] | null;
  zoom: number;
  playheadRef: React.MutableRefObject<number>;
  playing: boolean;
  outDur: number;
  hasCamera: boolean;
  hasMic: boolean;
  hasSystem: boolean;
  layers: Layers;
  selLayer: { layer: LayerKey; idx: number } | null;
  onSelectLayerRange: (layer: LayerKey, idx: number) => void;
  selectedSeg: number | null;
  onSelectSeg: (i: number | null) => void;
  onSeek: (out: number) => void;
  onSegmentsCommit: (segs: Segment[]) => void;
  onRestoreCamera?: () => void;
}

export default function Timeline({
  segments,
  words,
  zoom,
  playheadRef,
  playing,
  outDur,
  hasCamera,
  hasMic,
  hasSystem,
  layers,
  selLayer,
  onSelectLayerRange,
  selectedSeg,
  onSelectSeg,
  onSeek,
  onSegmentsCommit,
  onRestoreCamera,
}: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<Segment[] | null>(null);
  const segs = draft ?? segments;
  const starts = useMemo(() => segStarts(segs), [segs]);
  const width = Math.max(outDur * zoom + 80, 300);

  // ----- scrubbing -----
  const scrub = (e: React.PointerEvent) => {
    e.preventDefault();
    const inner = e.currentTarget.closest(".tl-inner");
    if (!inner) return;
    const rect = inner.getBoundingClientRect();
    const seek = (clientX: number) =>
      onSeek(Math.min(Math.max((clientX - rect.left) / zoom, 0), outDur));
    seek(e.clientX);
    const onMove = (ev: PointerEvent) => seek(ev.clientX);
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ----- trimming -----
  const startTrim = (e: React.PointerEvent, idx: number, edge: "start" | "end") => {
    e.stopPropagation();
    e.preventDefault();
    const startX = e.clientX;
    const orig = segments.map((s) => ({ ...s }));
    let cur = orig;
    const onMove = (ev: PointerEvent) => {
      const dSrc = ((ev.clientX - startX) / zoom) * orig[idx].speed;
      const next = orig.map((s) => ({ ...s }));
      const s = next[idx];
      if (edge === "start") s.start = Math.min(Math.max(orig[idx].start + dSrc, 0), s.end - 0.05);
      else s.end = Math.max(orig[idx].end + dSrc, s.start + 0.05);
      cur = next;
      setDraft(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDraft(null);
      if (JSON.stringify(cur) !== JSON.stringify(orig)) onSegmentsCommit(cur);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  // ----- ruler ticks -----
  const ticks = useMemo(() => {
    const stepOptions = [0.5, 1, 2, 5, 10, 15, 30, 60, 120];
    const step = stepOptions.find((s) => s * zoom >= 56) ?? 300;
    const out: number[] = [];
    for (let t = 0; t <= outDur + step; t += step) out.push(t);
    return out;
  }, [zoom, outDur]);

  const fmtTick = (t: number) =>
    t >= 60 ? `${Math.floor(t / 60)}:${String(Math.round(t % 60)).padStart(2, "0")}` : `${t}s`;

  return (
    <div className="timeline">
      <div className="tl-labels">
        <div className="tl-label ruler-label" />
        {words !== null && <div className="tl-label">Words</div>}
        <div className="tl-label screen">Screen</div>
        {(hasCamera || onRestoreCamera) && (
          <div className="tl-label">
            Camera
            {onRestoreCamera && (
              <button className="link small" onClick={onRestoreCamera}>
                restore
              </button>
            )}
          </div>
        )}
        {hasMic && <div className="tl-label">Mic</div>}
        {hasSystem && <div className="tl-label">System</div>}
      </div>
      <div className="tl-scroll" ref={scrollRef}>
        {/* one scrub handler on the whole surface: any click seeks, drag scrubs */}
        <div className="tl-inner" style={{ width }} onPointerDown={scrub}>
          <div className="tl-ruler">
            {ticks.map((t) => (
              <div key={t} className="tick" style={{ left: t * zoom }}>
                <span>{fmtTick(t)}</span>
              </div>
            ))}
          </div>

          {words !== null && (
            <div className="tl-row words-row">
              {words.map((w, i) => {
                const out = srcToOut(segs, (w.start + w.end) / 2);
                if (out === null) return null;
                const pos = srcToOut(segs, w.start) ?? out;
                return (
                  <div
                    key={i}
                    className="word-chip"
                    style={{ left: pos * zoom }}
                    title={w.text}
                    onPointerDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onSeek(pos);
                    }}
                  >
                    {w.text}
                  </div>
                );
              })}
            </div>
          )}

          <div className="tl-row seg-row">
            {segs.map((s, i) => (
              <div
                key={i}
                className={`seg-block ${selectedSeg === i ? "selected" : ""} ${
                  s.speed !== 1 ? "sped" : ""
                }`}
                style={{ left: starts[i] * zoom, width: Math.max(segOutLen(s) * zoom, 6) }}
                onPointerDown={() => {
                  // select; the bubbling tl-inner scrub handles the seek
                  onSelectSeg(i);
                }}
              >
                {s.speed !== 1 && <span className="speed-badge">{s.speed}×</span>}
                <div className="trim-handle left" onPointerDown={(e) => startTrim(e, i, "start")} />
                <div className="trim-handle right" onPointerDown={(e) => startTrim(e, i, "end")} />
              </div>
            ))}
          </div>

          {hasCamera && (
            <LayerRow
              layer="camera"
              cls="cam"
              layers={layers}
              segs={segs}
              starts={starts}
              zoom={zoom}
              selLayer={selLayer}
              onSelect={onSelectLayerRange}
            />
          )}
          {!hasCamera && onRestoreCamera && (
            <div className="tl-row aux-row deleted" style={{ width: outDur * zoom }}>
              <span className="muted small">camera layer deleted</span>
            </div>
          )}
          {hasMic && (
            <LayerRow
              layer="mic"
              cls="mic"
              layers={layers}
              segs={segs}
              starts={starts}
              zoom={zoom}
              selLayer={selLayer}
              onSelect={onSelectLayerRange}
            />
          )}
          {hasSystem && (
            <LayerRow
              layer="system"
              cls="sys"
              layers={layers}
              segs={segs}
              starts={starts}
              zoom={zoom}
              selLayer={selLayer}
              onSelect={onSelectLayerRange}
            />
          )}

          <Playhead playheadRef={playheadRef} zoom={zoom} playing={playing} scrollRef={scrollRef} />
        </div>
      </div>
    </div>
  );
}

/**
 * One secondary layer's track: its kept ranges, intersected with the global
 * segments so blocks land at the right output-time positions. Click a block to
 * select the underlying range; Split (S) then cuts it, Delete (⌫) removes it.
 */
function LayerRow({
  layer,
  cls,
  layers,
  segs,
  starts,
  zoom,
  selLayer,
  onSelect,
}: {
  layer: LayerKey;
  cls: string;
  layers: Layers;
  segs: Segment[];
  starts: number[];
  zoom: number;
  selLayer: { layer: LayerKey; idx: number } | null;
  onSelect: (layer: LayerKey, idx: number) => void;
}) {
  return (
    <div className="tl-row aux-row">
      {layers[layer].map((r, ri) =>
        segs.map((s, si) => {
          const a = Math.max(r.start, s.start);
          const b = Math.min(r.end, s.end);
          if (b <= a) return null;
          const left = (starts[si] + (a - s.start) / s.speed) * zoom;
          const w = ((b - a) / s.speed) * zoom;
          const sel = selLayer?.layer === layer && selLayer.idx === ri;
          return (
            <div
              key={`${ri}-${si}`}
              className={`layer-block ${cls} ${sel ? "selected" : ""} ${r.cam ? "custom" : ""}`}
              style={{ left, width: Math.max(w, 4) }}
              title={r.cam ? "Camera slice with its own position" : undefined}
              onPointerDown={() => {
                // select; the bubbling tl-inner scrub handles the seek
                onSelect(layer, ri);
              }}
            />
          );
        })
      )}
    </div>
  );
}

function Playhead({
  playheadRef,
  zoom,
  playing,
  scrollRef,
}: {
  playheadRef: React.MutableRefObject<number>;
  zoom: number;
  playing: boolean;
  scrollRef: React.RefObject<HTMLDivElement>;
}) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let raf = 0;
    const tick = () => {
      const x = playheadRef.current * zoom;
      if (el.current) el.current.style.transform = `translateX(${x}px)`;
      const sc = scrollRef.current;
      if (sc && playing) {
        const view = sc.scrollLeft;
        if (x < view + 20 || x > view + sc.clientWidth - 60) {
          sc.scrollLeft = Math.max(x - 100, 0);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [zoom, playing, playheadRef, scrollRef]);
  return <div className="playhead" ref={el} />;
}
