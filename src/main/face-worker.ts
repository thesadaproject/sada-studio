/**
 * Electron utilityProcess entry: finds faces in one small picture at a time (YuNet on `onnxruntime-node`, one thread).
 * Apart from the main process and the renderer: neither a slow inference nor a crash touches the live. A picture lives
 * in memory for the time of its inference; nothing is written.
 */
import { InferenceSession, Tensor } from "onnxruntime-node";
import { decodeFaces, FRAME_BYTES, INPUT_SIZE, toInput, type Face } from "../core/face/yunet";

export type FaceWorkerIn = { type: "model"; bytes: Uint8Array } | { type: "frame"; rgba: Uint8Array };
export type FaceWorkerOut = { type: "faces"; faces: Face[] } | { type: "error"; message: string };

const port = process.parentPort;
let session: Promise<InferenceSession> | null = null;
const input = new Float32Array(3 * INPUT_SIZE * INPUT_SIZE);

async function look(rgba: Uint8Array): Promise<Face[]> {
  if (!session) throw new Error("no model");
  if (rgba.byteLength !== FRAME_BYTES) throw new Error("unexpected picture size");
  const s = await session;
  const tensor = new Tensor("float32", toInput(rgba, input), [1, 3, INPUT_SIZE, INPUT_SIZE]);
  const out = await s.run({ [s.inputNames[0]!]: tensor });
  return decodeFaces(Object.fromEntries(Object.entries(out).map(([name, t]) => [name, t.data as Float32Array])));
}

port?.on("message", ({ data }: { data: FaceWorkerIn }) => {
  if (data.type === "model") {
    session = InferenceSession.create(data.bytes, { intraOpNumThreads: 1, interOpNumThreads: 1 });
    session.catch(() => undefined); // reported by the first picture
    return;
  }
  look(data.rgba).then(
    (faces) => port.postMessage({ type: "faces", faces } satisfies FaceWorkerOut),
    (e: unknown) => port.postMessage({ type: "error", message: e instanceof Error ? e.message : String(e) } satisfies FaceWorkerOut),
  );
});
