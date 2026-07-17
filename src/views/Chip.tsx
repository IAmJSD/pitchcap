import { useEffect, useState } from "react";
import { recordingStatus, stopRecording } from "../ipc";
import { fmtClock } from "../model";

export default function Chip() {
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [sources, setSources] = useState<string[]>([]);
  const [now, setNow] = useState(Date.now());
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    recordingStatus().then((s) => {
      setStartedAt(s.started_at);
      setSources(s.sources);
    });
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, []);

  const elapsed = startedAt ? (now - startedAt) / 1000 : 0;

  return (
    <div className="chip" data-tauri-drag-region>
      <span className="rec-dot pulse" />
      <span className="chip-time">{fmtClock(elapsed)}</span>
      <span className="chip-sources">
        {sources.includes("camera") && <span title="camera">📷</span>}
        {sources.includes("mic") && <span title="microphone">🎙️</span>}
        {sources.includes("system") && <span title="system audio">🔊</span>}
      </span>
      <button
        className="btn stop"
        disabled={stopping}
        onClick={async () => {
          setStopping(true);
          try {
            await stopRecording();
          } catch (e) {
            setStopping(false);
            alert(String(e));
          }
        }}
      >
        {stopping ? "Finishing…" : "■ Stop"}
      </button>
    </div>
  );
}
