# Khutba translation on this computer

During a khutba, Sada Studio writes down what the imam says and translates it into French, once, on the mosque's
computer. The result goes to the server, which shares it out: subtitles on the mosque's screens, transcript kept for the
clips. When this computer cannot do it, the server does the same work with the same models.

## When it runs

1. The mosque's setting reaches the application with the heartbeat: `config.captions_local: true`. Missing (older server)
   means no. From then on the models are downloaded in the background, ahead of any live.
2. While this computer sends a live, it reports every 2 s, and at once when it has something to say. The answer decides
   the rest: `warm` loads the models, `wanted` starts the work.
3. The models leave the memory 60 s after nothing is asked any more.

The microphone muted: nothing is processed, and the sentence that had begun is dropped.

## Pipeline

```
programme audio (16 kHz mono, the recitation's tap) ─▶ main ─▶ utilityProcess captions-worker.js
                                                                 voice detector ─▶ sentences ─▶ language ─▶ text
main ◀──────────────────────────────────────────────────────────────────────────────────────────────────────┘
 ├─ POST {baseUrl}/api/v1/studio/live/captions   text heard ─▶   ◀─ prompts to translate
 └─ llama-server (child process, 127.0.0.1)      prompt ─▶ French ─▶ next report
```

- **Sentences** (`src/core/captions/segmenter.ts`): WebRTC's voice detector on 30 ms frames; cut on a pause, or at the
  quietest moment for someone who never pauses.
- **Language** (`src/core/captions/language.ts`): Whisper tiny gives the share of Arabic and French. Arabic goes to
  FastConformer, French to Whisper small, loaded at the first French sentence. A sentence that mixes both and that no
  model follows gives nothing; a doubtful one is sent with `sure: false` and is not shown.
- **Whisper runs on `onnxruntime-node`** (`src/main/captions-asr.ts`), not on sherpa-onnx, which returns neither the
  language shares nor the certainty of a text. sherpa-onnx runs FastConformer.
- **Translation** (`src/main/captions-llama.ts`): Hy-MT2 behind llama.cpp's `llama-server`, on the processor, reachable
  from this computer only and with a key drawn at each start. The prompt comes complete from the server: **the rules for
  religious texts (verses, formulas, glossary) live there, never here.**

The cutting, the thresholds and the translation settings are those of `sada/captions/` in the server's repository: change
both together.

## The live comes first

- Both processes run at low priority (nice 10), each on at most 4 threads and two fewer than the cores.
- During a live the download is held to 2 MB/s.
- Every 2 s the application looks at how long the oldest unfinished sentence has waited. More than 8 s at 5 looks within a
  minute: it reports `slow`, frees the memory, and leaves the work to the server until the end of the live. It never comes
  back during the same live, so the captions do not change hands twice.
- A process that dies is started again; at the third failure in a live the state is `off`, and the server takes over.
- An older server (`404`) is asked again every 10 minutes.

## Requirements

4 cores and 8 GB of memory, on macOS (Apple Silicon), Windows or Linux. **Not on Intel Macs**: ONNX Runtime and llama.cpp
publish no binary for them, and the server does the work.

Measured on 3 minutes of a real khutba (Arabic, with 20 s of French), on an M2 Pro busy with other work: about 40% of one
core for listening and 35% for translating; 1.2 GB of memory each at most (0.7 GB for listening before any French);
text 2.6 s and French 4 s after the end of a sentence (median; 5 s and 7 s at worst).

The same sentence may be translated in slightly different words from one time to the next, on the server too: the model's
arithmetic depends on the prompt that came before.

## Models

About 1.8 GB, downloaded once into `<userData>/captions/`, resumed after an interruption and checked against the SHA-256
written in `src/core/captions/models.ts`. Nothing is shipped in the installer. `SADA_STUDIO_CAPTIONS_MODELS=/folder` uses
another folder, for tests.

| Role | Model | Licence |
| --- | --- | --- |
| Arabic speech | NVIDIA FastConformer `stt_ar_fastconformer_hybrid_large_pc_v1.0`, 8 bits | CC BY 4.0 |
| Which language | Whisper tiny, full precision (the 8-bit one misses French) | MIT |
| French speech | Whisper small, 8 bits | MIT |
| Translation | Tencent Hy-MT2 1.8B, Q4_K_M | Apache 2.0 |
| Program | llama.cpp `b13605`, processor only | MIT |

## Privacy

The sound never leaves the computer. The text goes to the mosque's own Sadā server. The only other traffic is the download
of the models, from Hugging Face and GitHub.
