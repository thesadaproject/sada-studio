/**
 * Electron utilityProcess entry: listens to the khutba for its captions (`captions-engine.ts`). Apart from the window
 * and from the main process, and at a low priority: capture, encoding and face detection come first.
 */
import { setPriority } from "node:os";
import { loadRecogniser } from "./captions-asr";
import { CaptionsEngine, LAG_EVERY_MS, type CaptionsWorkerIn, type CaptionsWorkerOut } from "./captions-engine";
import { FRAME_SAMPLES, RATE } from "../core/captions/segmenter";

const port = process.parentPort;

/** WebRTC's voice detector, the one the server cuts with, equally demanding. */
async function webrtcVoice(): Promise<(frame: Int16Array) => boolean> {
  const vad = await (await import("@echogarden/fvad-wasm")).default();
  const handle = vad._fvad_new();
  const at = vad._malloc(FRAME_SAMPLES * 2);
  if (!handle || !at || vad._fvad_set_mode(handle, 2) !== 0 || vad._fvad_set_sample_rate(handle, RATE) !== 0) throw new Error("no voice detector");
  return (frame) => {
    vad.HEAP16.set(frame, at / 2);
    return vad._fvad_process(handle, at, frame.length) === 1;
  };
}

if (port) {
  try {
    setPriority(10);
  } catch {
    // stays at the normal priority
  }
  const emit = (m: CaptionsWorkerOut) => port.postMessage(m);
  const engine = new CaptionsEngine({ load: loadRecogniser, voice: webrtcVoice, emit });
  setInterval(() => emit({ type: "lag", ms: engine.lagMs }), LAG_EVERY_MS);
  port.on("message", ({ data }: { data: CaptionsWorkerIn }) => void engine.handle(data));
}
