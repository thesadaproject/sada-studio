import { waitGathered } from "./gathering";
import type { ConnectOptions } from "./types";
import { limitVideo, preferH264, sendH264 } from "./whip";

/** How the answer to a screen goes back to the server. */
export interface DirectSignaling {
  answer(session: string, sdp: string): Promise<void>;
  /** The screen goes back to the relay at once instead of waiting for an answer that will not come. */
  refuse(session: string): Promise<void>;
}

export interface DirectScreensOptions {
  signaling: DirectSignaling;
  /** What the live publishes now, or null when nothing may be shown on a screen. */
  outgoing(): MediaStream | null;
  createPeer?(): RTCPeerConnection;
  onCount?(screens: number): void;
  /** Taking new screens became possible or impossible. */
  onAvailable?(available: boolean): void;
}

/** One encoding per screen: beyond this the computer has better things to do. */
export const MAX_SCREENS = 4;
export const GATHER_MS = 1_500;
/** A screen that does not connect, or stays silent, for this long is let go. */
const CONNECT_MS = 10_000;
const DISCONNECTED_MS = 5_000;
/** Consecutive seconds the live's own encoder must lack CPU before a screen is let go, then the pause without new ones. */
export const STRAIN_SAMPLES = 5;
export const STRAIN_PAUSE_MS = 2 * 60_000;

interface Screen {
  pc: RTCPeerConnection;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * Sends what the live publishes straight to the screens of the mosque's network, one RTCPeerConnection each. The tracks
 * are the ones WHIP sends: nothing is composed twice, and a muted microphone is silent here too.
 * No error of a screen leaves this class: the broadcast must never notice.
 */
export class DirectScreens {
  private readonly screens = new Map<string, Screen>();
  private limits: ConnectOptions = {};
  private strain = 0;
  private pause: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly o: DirectScreensOptions) {}

  get count(): number {
    return this.screens.size;
  }

  /** False for a while after the computer proved too weak for the live and its screens together. */
  get available(): boolean {
    return this.pause === undefined;
  }

  setLimits(limits: ConnectOptions): void {
    this.limits = limits;
  }

  async offer(session: string, sdp: string): Promise<void> {
    if (this.screens.has(session)) return;
    const stream = this.o.outgoing();
    if (!stream || !this.available || this.screens.size >= MAX_SCREENS) return this.refuse(session);
    let screen: Screen;
    try {
      screen = { pc: (this.o.createPeer ?? (() => new RTCPeerConnection()))() };
    } catch {
      return this.refuse(session);
    }
    const { pc } = screen;
    this.screens.set(session, screen); // counted at once: offers may arrive together
    this.o.onCount?.(this.count);
    let answered = false;
    const current = () => this.screens.get(session) === screen;
    try {
      screen.timer = setTimeout(() => this.drop(session, screen), CONNECT_MS);
      pc.addEventListener("connectionstatechange", () => this.onState(session, screen));
      await pc.setRemoteDescription({ type: "offer", sdp });
      for (const tr of pc.getTransceivers()) {
        const kind = tr.receiver.track.kind;
        tr.direction = "sendonly";
        tr.sender.setStreams?.(stream); // one stream: the screen keeps picture and sound in step
        if (kind === "video") preferH264(tr);
      }
      await this.applyTracks(pc, stream);
      await pc.setLocalDescription(await pc.createAnswer());
      await limitVideo(pc, this.limits);
      for (const sender of pc.getSenders()) if (sender.track?.kind === "video") await sendH264(sender);
      await waitGathered(pc, GATHER_MS);
      const answer = pc.localDescription?.sdp;
      if (!current()) return;
      if (!answer) throw new Error("empty answer");
      answered = true;
      await this.o.signaling.answer(session, answer); // refused when it comes too late: the screen is on the relay
      const now = this.o.outgoing(); // the output may have switched (camera to scene) while negotiating
      if (current() && now && now !== stream) await this.applyTracks(pc, now);
    } catch {
      if (!current()) return;
      this.drop(session, screen);
      if (!answered) await this.refuse(session);
    }
  }

  /** The live now sends other tracks: so do the screens, on the same connections. */
  replaceTracks(stream: MediaStream): void {
    for (const { pc } of this.screens.values()) void this.applyTracks(pc, stream).catch(() => undefined);
  }

  /**
   * Called every second of the live: is the live's own encoder short of CPU? If it lasts, the latest screen goes back to
   * the relay. A short uplink is no reason: that screen would then load the internet connection even more.
   */
  sample(cpuLimited: boolean): void {
    this.strain = cpuLimited && this.screens.size > 0 ? this.strain + 1 : 0;
    if (this.strain < STRAIN_SAMPLES) return;
    this.strain = 0;
    const last = [...this.screens].at(-1);
    if (last) this.drop(last[0], last[1]);
    const wasAvailable = this.available;
    clearTimeout(this.pause);
    this.pause = setTimeout(() => {
      this.pause = undefined;
      this.o.onAvailable?.(true);
    }, STRAIN_PAUSE_MS);
    if (wasAvailable) this.o.onAvailable?.(false);
  }

  close(session: string): void {
    const screen = this.screens.get(session);
    if (screen) this.drop(session, screen);
  }

  /** Synchronous, so that quitting never waits for a screen. */
  closeAll(): void {
    for (const [session, screen] of this.screens) this.drop(session, screen);
    this.strain = 0;
  }

  dispose(): void {
    this.closeAll();
    clearTimeout(this.pause);
    this.pause = undefined;
  }

  private async applyTracks(pc: RTCPeerConnection, stream: MediaStream): Promise<void> {
    await Promise.all(
      pc.getTransceivers().map(async (tr) => {
        const next = (tr.receiver.track.kind === "video" ? stream.getVideoTracks() : stream.getAudioTracks())[0];
        // Always asked for: `sender.track` is late while another replacement is in flight, and the browser keeps the order.
        if (next) await tr.sender.replaceTrack(next);
      }),
    );
  }

  private onState(session: string, screen: Screen): void {
    if (this.screens.get(session) !== screen) return;
    const state = screen.pc.connectionState;
    if (state === "connected") clearTimeout(screen.timer);
    else if (state === "failed" || state === "closed") this.drop(session, screen);
    else if (state === "disconnected") {
      clearTimeout(screen.timer);
      screen.timer = setTimeout(() => this.drop(session, screen), DISCONNECTED_MS);
    }
  }

  private drop(session: string, screen: Screen): void {
    if (this.screens.get(session) !== screen) return;
    this.screens.delete(session);
    clearTimeout(screen.timer);
    try {
      screen.pc.close();
    } catch {
      /* already closed */
    }
    this.o.onCount?.(this.count);
  }

  private async refuse(session: string): Promise<void> {
    await this.o.signaling.refuse(session).catch(() => undefined);
  }
}
