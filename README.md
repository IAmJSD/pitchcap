# PitchCap

[![Build Desktop App](https://github.com/iamjsd/pitchcap/actions/workflows/desktop-build.yml/badge.svg)](https://github.com/iamjsd/pitchcap/actions/workflows/desktop-build.yml)

A macOS screen-recorder + video editor built with Tauri 2 (Rust backend, React/TypeScript frontend).

## Flow

1. **Record** — press `⌘⇧6` anywhere (or use the menu-bar icon → *Record Region*). Drag to
   select a screen region, then choose sources: camera, microphone, and system audio
   (system audio needs a loopback device such as BlackHole — `brew install blackhole-2ch`).
2. While recording, a pulsing red **bounding rectangle** marks the capture region and a small
   chip below it shows elapsed time, active sources, and a Stop button. `⌘⇧6` also stops
   (one shortcut toggles start and stop), as does clicking the menu-bar stop icon.
3. **Edit** — on stop, the editor opens automatically:
   - the mic track is **transcribed** (whisper.cpp) and words appear on the timeline and in a
     transcript panel — click a word to seek, drag-select words and press **Cut** to remove
     that part of the video ("crop by text"),
   - the **camera is a layer**: drag to move, corner-handle to resize, `⌫`/✕ to delete
     (restorable from the timeline),
   - **split** (`S`), trim segment edges, delete segments (`⌫`), per-segment **speed**
     (0.5×–4×), spatial **crop**, undo (`⌘Z`),
   - **Export** renders everything (cuts, speeds, crop, camera overlay, mixed audio) to MP4
     via a single ffmpeg filtergraph, with progress.

Recordings live in `~/Movies/PitchCap/rec-*/`.

## Dev

```sh
npm install
npm run tauri dev   # dev server runs on port 5183
```

Requirements: `ffmpeg` and `whisper-cpp` (`brew install ffmpeg whisper-cpp`). The whisper model
(`ggml-base.en.bin`, ~148 MB) is bundled into built apps as a resource and dumped to
`~/.pitchcap/models/` on first transcription. For dev checkouts, download it once into `models/`:

```sh
mkdir -p models && curl -fL -o models/ggml-base.en.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin
```

(`$PITCHCAP_MODEL` overrides the model path.)

First recording will trigger macOS permission prompts (Screen Recording, Microphone, Camera)
for the process that launched the app — in dev, that's your terminal.

## Architecture

- `src-tauri/src/recorder.rs` — spawns `screencapture -v -R…` for the region video (held-open
  stdin; SIGINT to finalize) and `ffmpeg -f avfoundation` for camera/mic/system audio. All
  captures stop together, so the editor **end-aligns** every source to the screen clock.
- `src-tauri/src/transcribe.rs` — mic → 16 kHz wav → `whisper-cli -ml 1 -sow` → word timestamps.
- `src-tauri/src/export.rs` — builds the ffmpeg filtergraph: crop → camera overlay → per-segment
  trim/setpts/atempo → concat. `cargo run --example pipeline -- <dir>` exercises transcribe +
  export end-to-end against synthesized media.
- `src/model.ts` — the edit model: an array of `{start, end, speed}` source segments defines the
  output timeline; all edits are source-time operations, playback maps output→source time.
- `src/views/` — one React view per window label: region-select overlay, recording border,
  stop chip, editor (preview stage, timeline, transcript).
- `scripts/gen-icons.mjs` — procedurally renders `app-icon.png` and the tray icons;
  `npx tauri icon` derives the platform icon set from it.

## License

Apache License 2.0 — see [LICENSE](LICENSE).
