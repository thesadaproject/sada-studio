# Live Quran Recitation Tracking (Verse Overlay)

During a live broadcast (especially Tarawih), Sadā Studio can follow the Quran recitation in real time and display a
compact lower-third banner showing the current surah and ayah (Arabic surah name + localized `Sourate <name> · verset <n>`).

## How it works

1. **Server authority, Studio rendering**: Like the other overlays (`qr`, `banner`, `logo`), whether the `verse` overlay
   is enabled (`overlays.verse.visible`) is stored on the Sadā server and toggled from either the web Régie or the Studio
   Régie. Studio renders the banner locally whenever `compositing === "studio"` (or in rehearsal/preview mode). In
   `compositing === "server"`, Studio draws nothing for it.
2. **Audio tap (renderer)**: When Studio is publishing (live, preview, or setup rehearsal) and `overlays.verse.visible`
   is `true`, an `AudioWorklet` (`recitation-worklet.js`) taps the outgoing programme audio stream, mixes to mono,
   downsamples to 16 kHz, and sends ~100 ms (`1600`-sample) `Float32` chunks over a dedicated `MessagePort` to the main
   process. When the microphone is muted, no audio is pushed.
3. **Isolated inference (`utilityProcess`)**: The main process validates each chunk and forwards it to an Electron
   `utilityProcess` (`recitation-worker.js`) running `@tilawa/core/node` on `onnxruntime-node`. Inference never runs in
   the renderer and never blocks the main event loop. Any failure is caught and isolated so it can never interrupt a live.
4. **Smoothing (`src/core/recitation/smoother.ts`)**: Raw position events are filtered before reaching the screen:
   - Only `locked` positions with confidence `>= 0.55` qualify.
   - Switching surah requires 2 consecutive qualifying events (~1.5 s).
   - Within a surah, forward or backward jumps greater than 2 ayahs must persist for at least 4 s (guards against
     *mutashabihat* false jumps).
   - After 10 s without word progression (e.g. *ruku'*, *sujud*, *du'a*), the banner smoothly fades out.
5. **Rendering**: Drawn onto the programme compositor canvas with smooth fade-in/fade-out and zero flicker across ayah
   updates. When the free `banner` overlay is also visible, the verse lower-third stacks cleanly above it.

## Privacy

- **Audio never leaves the computer.** All downsampling and neural inference run strictly offline on-device.
- **Telemetry is hard-disabled**: `TILAWA_TELEMETRY=0` is set in the worker environment and `createTilawa` is called
  with `{ telemetry: false }`.
- The only network traffic is the one-time download of the acoustic model weights (~68 MB) on first use.

## Model cache & self-hosting

- The ONNX acoustic model (~68 MB) is downloaded lazily the first time the verse overlay is activated during a
  broadcast and cached in:
  - `<userData>/tilawa/` (macOS: `~/Library/Application Support/Sada Studio/tilawa/`, Windows: `%APPDATA%\Sada Studio\tilawa\`, Linux: `~/.config/Sada Studio/tilawa/`).
- Once loaded, the model stays in memory while the app runs; toggling the overlay off or stopping the broadcast frees
  the recitation session immediately.
- To mirror or self-host the model files instead of fetching from `https://tilawa.dev/v3/`, set:
  ```bash
  SADA_STUDIO_TILAWA_ASSETS=https://your-mirror.example/tilawa/v3/
  ```
  This maps directly to `@tilawa/core`'s `assetBase` option.

## CPU & resource cost

- Measured real-time factor (RTF) on mosque recordings: **~0.045–0.05** on a single CPU thread with `onnxruntime-node`
  (roughly 5% of one CPU core while actively tracking).
- When `overlays.verse.visible` is off or Studio is not publishing, inference is stopped (0% CPU).

## Attribution

- **Tilawa** (`@tilawa/core`, MIT) by [yazinsai](https://github.com/yazinsai/tilawa).
- **Acoustic model weights**: licensed under **CC BY 4.0**, trained on public Quran recitation datasets including
  **tlog** (`tarteel-ai/tlog`, by Tarteel, CC BY 4.0) — see `@tilawa/core/NOTICE.md` for the complete dataset list.
- **Quran text**: derived from the Uthmani text by **Tanzil** ([tanzil.net](https://tanzil.net)).
- **ONNX Runtime** (`onnxruntime-node`, MIT).
