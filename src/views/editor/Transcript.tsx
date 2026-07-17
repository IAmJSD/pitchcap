import { useState } from "react";
import type { Word } from "../../types";
import { Segment, srcToOut } from "../../model";

interface Props {
  words: Word[] | null;
  state: "idle" | "running" | "done" | "error";
  error: string | null;
  segments: Segment[];
  onSeekSrc: (src: number) => void;
  onCutRange: (a: number, b: number) => void;
}

/**
 * Full-text transcript. Click a word to jump there; drag across words and hit
 * "Cut" to remove that span from the video. Words already cut are struck through.
 */
export default function Transcript({ words, state, error, segments, onSeekSrc, onCutRange }: Props) {
  const [anchor, setAnchor] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const sel: [number, number] | null =
    anchor !== null && focus !== null && anchor !== focus
      ? [Math.min(anchor, focus), Math.max(anchor, focus)]
      : null;

  return (
    <div className="transcript">
      <div className="transcript-head">
        <h3>Transcript</h3>
        {state === "running" && <span className="muted small">transcribing…</span>}
        {sel && words && (
          <button
            className="btn small danger"
            onClick={() => {
              onCutRange(words[sel[0]].start, words[sel[1]].end);
              setAnchor(null);
              setFocus(null);
            }}
          >
            ✂ Cut {sel[1] - sel[0] + 1} words
          </button>
        )}
      </div>
      <div
        className="transcript-body"
        onPointerUp={() => setDragging(false)}
        onPointerLeave={() => setDragging(false)}
      >
        {state === "error" && <p className="error small">{error}</p>}
        {state === "running" && <p className="muted">Listening to your voice track…</p>}
        {state === "done" && words && words.length === 0 && (
          <p className="muted">No speech detected.</p>
        )}
        {words?.map((w, i) => {
          const cut = srcToOut(segments, (w.start + w.end) / 2) === null;
          const inSel = sel && i >= sel[0] && i <= sel[1];
          return (
            <span
              key={i}
              className={`t-word ${cut ? "cut" : ""} ${inSel ? "sel" : ""}`}
              onPointerDown={(e) => {
                e.preventDefault();
                setAnchor(i);
                setFocus(i);
                setDragging(true);
              }}
              onPointerEnter={() => {
                if (dragging) setFocus(i);
              }}
              onClick={() => {
                if (anchor === focus) onSeekSrc(w.start + 0.001);
              }}
            >
              {w.text}{" "}
            </span>
          );
        })}
        {state === "idle" && <p className="muted">No microphone track — nothing to transcribe.</p>}
      </div>
      {sel && <p className="muted small pad">Tip: press Cut to remove the selected words from the video.</p>}
    </div>
  );
}
