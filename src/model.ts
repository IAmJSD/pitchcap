/**
 * Edit model: the output timeline is a sequence of kept source segments,
 * each with its own playback speed. All edit operations work in source time
 * (the screen recording's clock, which is the master).
 */

export interface CamXf {
  x: number;
  y: number;
  scale: number;
}

export interface Segment {
  start: number; // source seconds
  end: number;
  speed: number;
}

export const segOutLen = (s: Segment) => (s.end - s.start) / s.speed;

export const outDuration = (segs: Segment[]) => segs.reduce((a, s) => a + segOutLen(s), 0);

export interface OutPos {
  src: number;
  speed: number;
  seg: number;
  /** output time at the start of this segment */
  segOutStart: number;
}

/** Map an output-timeline position to a source position. Clamps to the end. */
export function outToSrc(segs: Segment[], t: number): OutPos | null {
  if (segs.length === 0) return null;
  let acc = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const len = segOutLen(s);
    if (t < acc + len || i === segs.length - 1) {
      const local = Math.min(Math.max(t - acc, 0), len);
      return { src: s.start + local * s.speed, speed: s.speed, seg: i, segOutStart: acc };
    }
    acc += len;
  }
  return null;
}

/** Map a source position to output time; null if that source range was cut. */
export function srcToOut(segs: Segment[], src: number): number | null {
  let acc = 0;
  for (const s of segs) {
    if (src >= s.start && src <= s.end) return acc + (src - s.start) / s.speed;
    acc += segOutLen(s);
  }
  return null;
}

const MIN_SEG = 0.05;

/** Remove [a, b] in source time from all segments. */
export function removeSrcRange(segs: Segment[], a: number, b: number): Segment[] {
  if (b <= a) return segs;
  const out: Segment[] = [];
  for (const s of segs) {
    if (b <= s.start || a >= s.end) {
      out.push(s);
      continue;
    }
    if (a > s.start + MIN_SEG) out.push({ ...s, end: Math.min(a, s.end) });
    if (b < s.end - MIN_SEG) out.push({ ...s, start: Math.max(b, s.start) });
  }
  return out.length > 0 ? out : segs;
}

/** Split the segment containing source position `src` into two. */
export function splitAtSrc(segs: Segment[], src: number): Segment[] {
  const out: Segment[] = [];
  for (const s of segs) {
    if (src > s.start + MIN_SEG && src < s.end - MIN_SEG) {
      out.push({ ...s, end: src }, { ...s, start: src });
    } else {
      out.push(s);
    }
  }
  return out;
}

export function deleteSegment(segs: Segment[], idx: number): Segment[] {
  if (segs.length <= 1) return segs;
  return segs.filter((_, i) => i !== idx);
}

export function setSegmentSpeed(segs: Segment[], idx: number, speed: number): Segment[] {
  return segs.map((s, i) => (i === idx ? { ...s, speed } : s));
}

/** Output time of the left edge of each segment. */
export function segStarts(segs: Segment[]): number[] {
  const starts: number[] = [];
  let acc = 0;
  for (const s of segs) {
    starts.push(acc);
    acc += segOutLen(s);
  }
  return starts;
}

// ---------- per-layer ranges ----------
// Each secondary layer (camera, mic, system) keeps its own list of intervals
// (in the master screen clock) during which it is active. Global segment cuts
// remove time from all layers; these ranges hide/mute just one layer.

export interface LayerRange {
  start: number;
  end: number;
  /** camera slices only: this slice's transform; undefined = the default position */
  cam?: CamXf;
}

export type LayerKey = "camera" | "mic" | "system";

export type Layers = Record<LayerKey, LayerRange[]>;

export function splitRangesAt(rs: LayerRange[], src: number): LayerRange[] {
  const out: LayerRange[] = [];
  for (const r of rs) {
    if (src > r.start + MIN_SEG && src < r.end - MIN_SEG) {
      // both halves inherit the slice's transform
      out.push({ ...r, end: src }, { ...r, start: src });
    } else {
      out.push(r);
    }
  }
  return out;
}

/** Index of the range containing source time t, or -1. */
export const rangeIndexAt = (rs: LayerRange[], t: number) =>
  rs.findIndex((r) => t >= r.start && t < r.end);

export const inRanges = (rs: LayerRange[], t: number) =>
  rs.some((r) => t >= r.start && t < r.end);

/** True when the ranges cover the whole [0, total] span (nothing hidden). */
export const rangesAreFull = (rs: LayerRange[], total: number) =>
  rs.length === 1 && rs[0].start <= 0.01 && rs[0].end >= total - 0.01;

export function fmtTime(t: number): string {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const cs = Math.floor((t % 1) * 10);
  return `${m}:${String(s).padStart(2, "0")}.${cs}`;
}

export function fmtClock(t: number): string {
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
