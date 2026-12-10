# Live Quran Recitation Tracking (Verse Overlay)

During a live broadcast (especially Tarawih), Sadā Studio can follow the Quran recitation in real time, for two
independent uses:

- an on-air lower-third banner showing the current surah and ayah (Arabic surah name + `Sourate <name> · verset <n>`);
- the Quran text on the mosque's screens (the back office's `/ecran` page), following the imam word by word.

The banner label follows the language of the Studio interface: the server gives the application no stream or mosque
language to follow.

## When it runs

Inference runs only while Studio is publishing (live, control-room preview or setup rehearsal), and only if there is
something to feed:

- the banner: `overlays.verse.visible` is on, the server knows the overlay (its overlays carry a `verse` entry) and
  Studio composes the programme (`compositing: "studio"`, preview or rehearsal);
- or the screens: the heartbeat reply says `config.recitation_screens: true` (missing means `false`). The banner is
  drawn only when the overlay is visible.

The rule is `recitationDemand` (`src/core/recitation/demand.ts`).

## Data flow

```
programme audio track ─ AudioWorklet (16 kHz mono, 100 ms) ─ MessagePort ─▶ main ─▶ utilityProcess (Tilawa)
                                                                                         │ position events
renderer: smoother ◀─────────────────────────────────────────── main ◀────────────────────┘
   ├─ verse ─▶ compositor (on-air banner)
   └─ {surah, ayah, word} ─▶ main ─▶ POST {baseUrl}/api/v1/studio/live/recitation ─▶ screens
```

1. **Server authority, Studio rendering**: like the other overlays (`qr`, `banner`, `logo`), `overlays.verse.visible`
   is stored on the Sadā server and toggled from either Régie.
2. **Audio tap (renderer)**: `recitation-worklet.js` taps the sound on air, mixes to mono, downsamples to 16 kHz and
   posts `Float32Array` chunks of 1600 samples over a dedicated `MessagePort`. The tap follows the audio track as it
   is replaced (microphone change, capture restart, mix on or off). Muted microphone: nothing is pushed. The chunks
   are copied, never transferred: a transferred `ArrayBuffer` reaches `MessagePortMain` as `null`.
3. **Isolated inference (`utilityProcess`)**: the main process validates each chunk and forwards it to
   `recitation-worker.js` (`@tilawa/core/node` on `onnxruntime-node`). Inference never runs in the renderer nor on the
   main event loop, and no failure of it touches the live.
4. **Smoothing (`src/core/recitation/smoother.ts`)**:
   - only `locked` positions with confidence `>= 0.55` qualify;
   - switching surah takes 2 consecutive qualifying events at least 500 ms apart;
   - within a surah, a jump of more than 2 ayahs (forward or backward) must persist 4 s (*mutashabihat* guard);
   - a non-qualifying event drops a pending switch or jump;
   - after 10 s without word progression (*ruku'*, *sujud*, *du'a*) the verse is hidden. The passage is remembered,
     so the two rules above still apply to what comes back.
5. **Position for the screens**: the shown `{surah, ayah}` plus the word of the latest accepted event for that ayah;
   `null` when hidden.
6. **Publishing (`src/core/recitation/publisher.ts`)**, in the main process, which holds the device secret:
   - body `{"seq": <int, increasing for the app run>, "position": {"surah", "ayah", "word"} | null}`, reply `204`;
   - sent at once on a change, at most 4 requests per second (the latest wins), and again every 5 s while a verse is
     shown; one `null` when it gets hidden or tracking stops; nothing when idle;
   - `404`: the server predates the route, nothing more is sent until the application restarts (logged once). `409`
     (not the publishing device) and any other failure are ignored; the next change or keep-alive tries again.

The Régie status line adds `écrans : texte affiché` while the screens follow the shown verse.

## Failures and platforms

- A failed model load or inference is retried for as long as tracking is requested (5 s, doubling up to 60 s). A
  worker that crashes (or hits an uncaught exception, on which it exits) is restarted, up to 5 times in a row.
- A failed audio tap is logged, shown in the status line and retried.
- **Intel Macs are not supported**: `onnxruntime-node` ships no `darwin/x64` binary. The status line says the feature
  is not available on this computer and nothing is started.
- `SADA_STUDIO_RECITATION_DEBUG=1` logs the audio received by the worker and every position event.
- Installing: `.npmrc` and CI set `onnxruntime-node-install=skip` / `ONNXRUNTIME_NODE_INSTALL=skip`, so that Linux x64
  does not download CUDA/TensorRT providers (inference is CPU only).

## Privacy

- **Audio never leaves the computer.** All downsampling and neural inference run strictly offline on-device.
- When the mosque shows the text on its screens, **only surah, ayah and word numbers** (and a sequence number) are
  sent, to the mosque's own Sadā server. Otherwise nothing about the recitation leaves the machine.
- **Telemetry is hard-disabled**: `TILAWA_TELEMETRY=0` is set in the worker environment and `createTilawa` is called
  with `{ telemetry: false }`.
- The only third-party network traffic is the one-time download of the acoustic model weights (~68 MB).

## Model cache & self-hosting

- The ONNX acoustic model (~68 MB) is downloaded in the background as soon as the application sees that the mosque
  uses the feature (verse overlay shown, or the screens setting), so that an automatic live does not wait for the
  network; it is retried until it succeeds, and cached in:
  - `<userData>/tilawa/` (macOS: `~/Library/Application Support/Sada Studio/tilawa/`, Windows: `%APPDATA%\Sada Studio\tilawa\`, Linux: `~/.config/Sada Studio/tilawa/`).
- Once loaded, the model stays in memory while the app runs; when nothing needs tracking any more, the recitation
  session is freed immediately.
- To mirror or self-host the model files instead of fetching from `https://tilawa.dev/v3/`, set:
  ```bash
  SADA_STUDIO_TILAWA_ASSETS=https://your-mirror.example/tilawa/v3/
  ```
  This maps directly to `@tilawa/core`'s `assetBase` option.

## CPU & resource cost

- Measured real-time factor (RTF) on mosque recordings: **~0.045–0.05** on a single CPU thread with `onnxruntime-node`
  (roughly 5% of one CPU core while actively tracking).
- When nothing needs tracking (see "When it runs"), inference is stopped (0% CPU).

## Attribution

- **Tilawa** (`@tilawa/core`, MIT) by [yazinsai](https://github.com/yazinsai/tilawa).
- **Acoustic model weights**: licensed under **CC BY 4.0**, trained on public Quran recitation datasets including
  **tlog** (`tarteel-ai/tlog`, by Tarteel, CC BY 4.0) — see `@tilawa/core/NOTICE.md` for the complete dataset list.
- **Quran text**: derived from the Uthmani text by **Tanzil** ([tanzil.net](https://tanzil.net)).
- **ONNX Runtime** (`onnxruntime-node`, MIT).
