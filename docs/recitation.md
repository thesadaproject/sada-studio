# Live Quran Recitation Tracking (Verse Overlay)

During a live broadcast (especially Tarawih), Sadā Studio can follow the Quran recitation in real time, for two
independent uses:

- an on-air **subtitle** of the verse being recited, at the bottom of the picture, the imam staying full frame;
- the Quran text on the mosque's screens (the back office's `/ecran` page), following the imam word by word.

The surah tag follows the language of the Studio interface: the server gives the application no stream or mosque
language to follow.

## The on-air subtitle

A panel in the mosque green, centred above the bottom margin (the mobile apps cover the corners and the bottom):

- the ayah in Uthmani Arabic (Amiri Quran, the same face and the same open-tanween display fix as the mosque's
  screens), the recited word lit in gold, the words already recited dimmed;
- underneath, the French translation (Hamidullah) when the heartbeat reply says
  `config.recitation_translation: "ar_fr"` (the default when missing); `"ar"` shows the Arabic alone;
- astride the top edge, a tag `Sourate An-Najm · 53:3`.

It is drawn only when `overlays.verse.visible` and Studio composes the programme. It stacks above the free banner and
narrows, still centred, beside a QR card in a bottom corner.

**Long ayahs.** At most two Arabic lines are shown. The ayah is laid out once; the page of two lines turns when the
recitation leaves it, so no word ever moves from one word to the next. The last page keeps two lines (it may repeat
one), so the panel keeps its height. The French is at most two lines: it is cut where the Arabic pages are cut (by
proportion of the words, preferably at a punctuation mark) and, when a part is still too long, cut again and turned as
the recitation advances. All of the translation is shown, with `…` marking a continuation. Hamidullah is not aligned
word for word with the Arabic: the correspondence is approximate by construction.

**Changes.** The highlight slides from word to word (180 ms); a new page or ayah fades through (320 ms) while the panel
glides to its new size; a hidden position fades the whole subtitle out.

**Fallback.** The compact lower-left banner (Arabic surah name + `Sourate <name> · verset <n>`) is shown instead when
the text is not available: a server without the text route, no network before the surah was ever fetched, an ayah the
text does not have, or the Quran font failing to load.

### The text

`GET {baseUrl}/api/v1/studio/quran/{surah}` (device auth), read only by `SadaHttpApi.getQuranSurah`:

```json
{"surah": 53, "name_ar": "…", "name_translit": "An-Najm", "ayahs": [{"words": ["…"], "fr": "…"}]}
```

`words[n - 1]` is the word `n` of a recitation position. The surah being recited is fetched when it becomes current,
and the next one ahead of time. The main process keeps it in memory and in `<userData>/quran/<surah>.json`: a cached
copy is used at once, so a live without network still has the text, and revalidated in the background
(`If-None-Match`, `Cache-Control: max-age`). A `404` means an older server (asked again after 10 minutes). Nothing
waits on the network: after 1.5 s without the text the compact banner stands in, and the subtitle replaces it when the
text arrives.

## When it runs

Inference runs only while Studio is publishing (live, control-room preview or setup rehearsal), and only if there is
something to feed:

- the subtitle: `overlays.verse.visible` is on, the server knows the overlay (its overlays carry a `verse` entry) and
  Studio composes the programme (`compositing: "studio"`, preview or rehearsal);
- or the screens: the heartbeat reply says `config.recitation_screens: true` (missing means `false`). The subtitle is
  drawn only when the overlay is visible.

The rule is `recitationDemand` (`src/core/recitation/demand.ts`).

## Data flow

```
programme audio track ─ AudioWorklet (16 kHz mono, 100 ms) ─ MessagePort ─▶ main ─▶ utilityProcess (Tilawa)
                                                                                         │ position events
renderer: smoother ◀─────────────────────────────────────────── main ◀────────────────────┘
   ├─ {surah, ayah, word} + text ─▶ compositor (on-air subtitle)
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
- The surah numbers of the text requests also reach that server, when the subtitle is shown.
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
- **Amiri Quran** font: [aliftype/amiri](https://github.com/aliftype/amiri), SIL Open Font License 1.1, bundled through
  `@fontsource/amiri-quran`.
- **French translation**: Muhammad Hamidullah, served by the Sadā server.
- **ONNX Runtime** (`onnxruntime-node`, MIT).
