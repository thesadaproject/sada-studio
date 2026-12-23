/**
 * YuNet (`face_detection_yunet_2023mar.onnx`, MIT): picture to input tensor, output tensors to faces.
 * Same model and same thresholds as the server (`sada/faces.py`), which reads it through OpenCV. Pure: no Electron,
 * no DOM, no runtime. Detection only: where a face is, never whose.
 */

/** Size of the picture looked at; the model's own input is a square, the rest of it stays black. */
export const FRAME_WIDTH = 640;
export const FRAME_HEIGHT = 360;
export const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT * 4;
export const INPUT_SIZE = 640;
const STRIDES = [8, 16, 32] as const;
export const SCORE_THRESHOLD = 0.6;
const OVERLAP = 0.3;

export interface Face {
  x: number;
  y: number;
  w: number;
  h: number;
  score: number;
}

/** Canvas pixels (RGBA) to the model's input: three planes, blue first, 0 to 255. `out` is reused between frames. */
export function toInput(rgba: Uint8Array | Uint8ClampedArray, out: Float32Array): Float32Array {
  const plane = INPUT_SIZE * INPUT_SIZE;
  for (let y = 0, p = 0; y < FRAME_HEIGHT; y++) {
    let o = y * INPUT_SIZE;
    for (let x = 0; x < FRAME_WIDTH; x++, p += 4, o++) {
      out[o] = rgba[p + 2]!;
      out[o + plane] = rgba[p + 1]!;
      out[o + 2 * plane] = rgba[p]!;
    }
  }
  return out;
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function overlap(a: Face, b: Face): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return (w * h) / (a.w * a.h + b.w * b.h - w * h);
}

/** Output tensors by name (`cls_8`, `obj_8`, `bbox_8`…) to faces, best first, one per person. */
export function decodeFaces(out: Readonly<Record<string, Float32Array | undefined>>, threshold = SCORE_THRESHOLD): Face[] {
  const found: Face[] = [];
  for (const s of STRIDES) {
    const cls = out[`cls_${s}`];
    const obj = out[`obj_${s}`];
    const box = out[`bbox_${s}`];
    if (!cls || !obj || !box) throw new Error(`unexpected face model: no output for stride ${s}`);
    const cols = INPUT_SIZE / s;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp01(cls[i]!) * clamp01(obj[i]!));
      if (score < threshold) continue;
      const w = Math.exp(box[4 * i + 2]!) * s;
      const h = Math.exp(box[4 * i + 3]!) * s;
      const cx = ((i % cols) + box[4 * i]!) * s;
      const cy = (Math.floor(i / cols) + box[4 * i + 1]!) * s;
      found.push({ x: cx - w / 2, y: cy - h / 2, w, h, score });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const kept: Face[] = [];
  for (const f of found) if (kept.every((k) => overlap(k, f) <= OVERLAP)) kept.push(f);
  return kept;
}
