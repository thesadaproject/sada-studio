/**
 * Does this computer follow the speech? One late sentence is a hiccup; being late again and again means the camera and
 * the encoder are fighting for the processor, and the server must take over. The answer is final for the live.
 */
export const LATE_MS = 8_000;
const WINDOW_MS = 60_000;
/** Late for some 10 s within a minute, at one look every 2 s. */
const LATE_LOOKS = 5;
export const LOOK_MS = 2_000;

export class SlownessWatch {
  private late: number[] = [];

  /** `lagMs`: how long the oldest unfinished sentence has been waiting. True: too slow. */
  look(lagMs: number, now: number): boolean {
    this.late = this.late.filter((at) => now - at < WINDOW_MS);
    if (lagMs > LATE_MS) this.late.push(now);
    return this.late.length >= LATE_LOOKS;
  }

  reset(): void {
    this.late = [];
  }
}
