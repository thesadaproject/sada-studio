/**
 * From the faces of each picture to the two durations the server needs (pure, injected clock). Same rules as
 * `SettledFaces` and `FaceGate` of the server (`sada/faces.py`): change both together.
 */
import { FRAME_WIDTH, type Face } from "./yunet";

export interface MinbarReport {
  /** Seconds since a frontal face was last seen; null: none seen yet. */
  absenceS: number | null;
  /** Seconds the same face has been standing at the same place; 0: nobody. */
  settledS: number;
}

interface Spot {
  x: number;
  y: number;
  size: number;
  since: number;
  last: number;
  hits: number;
  looks: number;
}

/** "The same face" is a matter of place only: within this many face widths of where it was first seen. */
const RADIUS = 2;
/** Not seen for this long (head turned, a hand in front): the face has left. */
const GAP_S = 2.5;
/** Seen in at least this share of the pictures, and at least three times: a stray detection is nobody. */
const RATIO = 0.5;
const MIN_HITS = 3;
/** Smallest face that can settle: a wide shot of the room is full of small faces that do not move (`face_min_size`). */
const MIN_WIDTH = 0.06 * FRAME_WIDTH;

export class MinbarWatch {
  private spots: Spot[] = [];
  private lastFace: number | null = null;
  /** Somebody that big was seen: smaller faces are the room's, and do not mean the minbar is occupied. */
  private seenClose = false;

  update(faces: readonly Face[], nowS: number): MinbarReport {
    for (const s of this.spots) s.looks++;
    const taken = new Set<Spot>();
    for (const f of faces) {
      if (f.w < MIN_WIDTH) continue;
      const x = f.x + f.w / 2;
      const y = f.y + f.h / 2;
      const dist = (s: Spot) => Math.abs(x - s.x) + Math.abs(y - s.y);
      const near = this.spots
        .filter((s) => !taken.has(s) && Math.abs(x - s.x) <= RADIUS * s.size && Math.abs(y - s.y) <= RADIUS * s.size)
        .sort((a, b) => dist(a) - dist(b))[0];
      if (near) {
        near.hits++;
        near.last = nowS;
        taken.add(near);
      } else {
        const s = { x, y, size: Math.max(1, f.w), since: nowS, last: nowS, hits: 1, looks: 1 };
        this.spots.push(s);
        taken.add(s);
      }
    }
    this.spots = this.spots.filter((s) => nowS - s.last <= GAP_S);
    const close = faces.some((f) => f.w >= MIN_WIDTH);
    this.seenClose ||= close;
    // a camera that only ever sees small faces (a very wide shot) still tells the end of the khutba by them
    if (close || (faces.length > 0 && !this.seenClose)) this.lastFace = nowS;
    const stays = this.spots.filter((s) => s.hits >= MIN_HITS && s.hits >= RATIO * s.looks).map((s) => s.last - s.since);
    return { absenceS: this.lastFace === null ? null : nowS - this.lastFace, settledS: Math.max(0, ...stays) };
  }

  reset(): void {
    this.spots = [];
    this.lastFace = null;
    this.seenClose = false;
  }
}

/** Stay from which the server starts the session (`face_start_s`): reached, it is told at once. */
export const SETTLED_S = 4;
export const REPORT_EVERY_S = 2;

/** Whether this report is worth a request: every 2 s, or at once when the imam takes place or leaves. */
export function worthSending(prev: { report: MinbarReport; atS: number } | null, next: MinbarReport, nowS: number): boolean {
  if (!prev || nowS - prev.atS >= REPORT_EVERY_S) return true;
  return prev.report.settledS >= SETTLED_S !== next.settledS >= SETTLED_S;
}
