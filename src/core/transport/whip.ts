import { ApiError, FatalError } from "../errors";
import { t } from "../messages";
import { waitGathered } from "./gathering";
import type { ConnectOptions, Transport, TransportStats } from "./types";

/** WHIP signaling (RFC 9725): three calls. The HTTP implementation lives in `api/sada-api.ts`. */
export interface WhipSignaling {
  /** Sends the SDP offer; returns the SDP answer and the resource id (Location). */
  offer(sdp: string): Promise<{ answer: string; resource: string }>;
  /** Candidats ICE tardifs (trickle), fragment `application/trickle-ice-sdpfrag`. */
  patchIce(resource: string, fragment: string): Promise<void>;
  close(resource: string): Promise<void>;
}

export interface WhipOptions {
  signaling: WhipSignaling;
  createPeer?: () => RTCPeerConnection;
  /** Maximum wait for ICE gathering before sending the offer. */
  gatherTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** Grace delay before declaring a "disconnected" link lost (it often comes back by itself). */
  disconnectGraceMs?: number;
  /**
   * How many times the first connection is tried (a fresh peer and a fresh server session each time) when the media
   * link does not come up (ICE timeout or failure). Signaling errors are never retried here. Default 1.
   */
  attempts?: number;
}

/** The signaling worked but the media link (ICE/DTLS) did not come up: the one failure worth a second try. */
export class IceNotEstablishedError extends Error {
  override readonly name = "IceNotEstablishedError";
}

/**
 * What the peer saw while connecting, to put a name on a "link not established" error without a Mac at hand:
 * which candidates it gathered (host, mDNS-obfuscated, server-reflexive, relay), the STUN/TURN error codes it got
 * (701 = a host candidate could not be gathered) and where ICE stopped. Counts and states only: no address, no secret.
 */
export class IceProbe {
  private host = 0;
  private mdns = 0;
  private srflx = 0;
  private relay = 0;
  private readonly errors = new Set<number>();

  constructor(pc: Pick<RTCPeerConnection, "addEventListener">) {
    pc.addEventListener("icecandidate", (ev) => this.onCandidate((ev as RTCPeerConnectionIceEvent).candidate?.candidate));
    pc.addEventListener("icecandidateerror", (ev) => {
      const code = (ev as RTCPeerConnectionIceErrorEvent).errorCode;
      if (typeof code === "number" && this.errors.size < 5) this.errors.add(code);
    });
  }

  private onCandidate(line: string | undefined): void {
    // candidate:<foundation> <component> <proto> <priority> <address> <port> typ <type> ...
    const f = line?.split(" ");
    if (!f || f.length < 8) return;
    const [address, type] = [f[4] ?? "", f[7]];
    if (type === "host") {
      this.host++;
      if (address.endsWith(".local")) this.mdns++;
    } else if (type === "srflx" || type === "prflx") this.srflx++;
    else if (type === "relay") this.relay++;
  }

  describe(pc: Pick<RTCPeerConnection, "iceConnectionState" | "iceGatheringState">): string {
    return t("whip.diag", {
      state: `${pc.iceConnectionState ?? "?"}/${pc.iceGatheringState ?? "?"}`,
      host: this.host,
      mdns: this.mdns,
      srflx: this.srflx,
      relay: this.relay,
      errors: [...this.errors].join(",") || "-",
    });
  }
}

/** WHIP transport: a sending RTCPeerConnection, negotiated in a single HTTP round trip. */
export class WhipTransport implements Transport {
  readonly kind = "whip";
  private pc: RTCPeerConnection | null = null;
  private resource: string | null = null;
  private lost: ((reason: string) => void) | null = null;
  private lostFired = false;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pendingIce: string[] = [];
  private closing = false;

  constructor(private readonly opts: WhipOptions) {}

  onLost(cb: (reason: string) => void): void {
    this.lost = cb;
  }

  async connect(stream: MediaStream, options: ConnectOptions = {}): Promise<void> {
    const attempts = Math.max(1, this.opts.attempts ?? 1);
    for (let n = 1; ; n++) {
      try {
        await this.attempt(stream, options);
        return;
      } catch (e) {
        const err = classifySignalingError(e);
        if (n >= attempts || this.closing || !(err instanceof IceNotEstablishedError)) {
          await this.close();
          throw err;
        }
        await this.dropAttempt(); // same transport, fresh peer and fresh server session
      }
    }
  }

  private async attempt(stream: MediaStream, options: ConnectOptions): Promise<void> {
    const pc = (this.opts.createPeer ?? (() => new RTCPeerConnection()))();
    this.pc = pc;
    const probe = new IceProbe(pc);
    for (const track of stream.getTracks()) {
      if (track.kind === "video") track.contentHint = "motion";
      const tr = pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
      if (track.kind === "video") preferH264(tr);
    }
    await limitVideo(pc, options);

    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      const line = `a=${ev.candidate.candidate}\r\n`;
      if (this.resource) void this.sendIce(line);
      else this.pendingIce.push(line);
    };

    await pc.setLocalDescription(await pc.createOffer());
    await waitGathered(pc, this.opts.gatherTimeoutMs ?? 2_000);
    const sdp = pc.localDescription?.sdp;
    if (!sdp) throw new Error(t("whip.emptyOffer"));

    const { answer, resource } = await this.opts.signaling.offer(sdp);
    if (this.closing) {
      await this.opts.signaling.close(resource).catch(() => undefined); // stopped while the offer was in flight
      throw new Error(t("whip.refused"));
    }
    this.resource = resource;
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
    if (this.pendingIce.length) void this.sendIce(this.pendingIce.splice(0).join(""));
    // The ICE budget starts once the server has answered: gathering and the signaling round trip (browser, back office,
    // relay) used to eat 2 s or more of the 10 s the relay itself grants before giving up on the handshake.
    await this.waitConnected(pc, this.opts.connectTimeoutMs ?? 10_000, probe);
    pc.onconnectionstatechange = () => this.onState(pc); // only a link that came up can be "lost"
    this.onState(pc);
  }

  /** Throws a failed attempt away (server session deleted, peer closed) so that the next one starts clean. */
  private async dropAttempt(): Promise<void> {
    clearTimeout(this.graceTimer);
    const { pc, resource } = this;
    this.pc = null;
    this.resource = null;
    this.pendingIce.length = 0;
    if (pc) {
      pc.onconnectionstatechange = null;
      pc.onicecandidate = null;
    }
    if (resource) await this.opts.signaling.close(resource).catch(() => undefined);
    pc?.close();
  }

  async getStats(): Promise<TransportStats> {
    const out: TransportStats = { bytesSent: 0 };
    if (!this.pc) return out;
    const report = await this.pc.getStats();
    report.forEach((r: Record<string, unknown>) => {
      if (r.type === "outbound-rtp" && typeof r.bytesSent === "number") {
        out.bytesSent += r.bytesSent;
        if (r.kind === "video" && typeof r.framesPerSecond === "number") out.fps = r.framesPerSecond;
        if (r.qualityLimitationReason === "cpu") out.cpuLimited = true;
      }
      if (r.type === "candidate-pair" && r.state === "succeeded" && typeof r.currentRoundTripTime === "number") {
        out.rttMs = Math.round(r.currentRoundTripTime * 1000);
      }
    });
    return out;
  }

  private replaceQueue: Promise<void> = Promise.resolve();
  private wanted: MediaStream | null = null;

  /**
   * Same connection, other media: each sender takes the new stream's track of its kind (WebRTC `replaceTrack`).
   * Calls are serialized and only the latest requested stream is applied: `sender.track` only changes once
   * `replaceTrack` settles, so two overlapping swaps (e.g. sound off then on at once) used to compare against a stale
   * track, skip the second one and leave the first one in place (a live that stays silent while the UI says it is on).
   */
  replaceTracks(stream: MediaStream): Promise<void> {
    this.wanted = stream;
    const run = this.replaceQueue.then(() => this.applyWanted());
    this.replaceQueue = run.catch(() => undefined);
    return run;
  }

  private async applyWanted(): Promise<void> {
    const pc = this.pc;
    const stream = this.wanted;
    if (!pc || this.closing || !stream) return;
    for (const sender of pc.getSenders()) {
      const kind = sender.track?.kind;
      if (!kind) continue;
      const next = (kind === "video" ? stream.getVideoTracks() : stream.getAudioTracks())[0];
      if (next && next !== sender.track) await sender.replaceTrack(next);
    }
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    await this.dropAttempt();
  }

  private async sendIce(fragment: string): Promise<void> {
    if (!this.resource) return;
    await this.opts.signaling.patchIce(this.resource, fragment).catch(() => undefined);
  }

  private fireLost(reason: string) {
    if (this.lostFired || this.closing) return;
    this.lostFired = true;
    this.lost?.(reason);
  }

  private onState(pc: RTCPeerConnection) {
    clearTimeout(this.graceTimer);
    if (pc.connectionState === "failed" || pc.connectionState === "closed") this.fireLost("Liaison perdue.");
    else if (pc.connectionState === "disconnected") {
      this.graceTimer = setTimeout(() => this.fireLost("Liaison interrompue."), this.opts.disconnectGraceMs ?? 3_000);
    }
  }

  private waitConnected(pc: RTCPeerConnection, timeoutMs: number, probe: IceProbe): Promise<void> {
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener("connectionstatechange", check);
      };
      const timer = setTimeout(() => {
        done();
        reject(new IceNotEstablishedError(`${t("whip.timeout")} ${probe.describe(pc)}`));
      }, timeoutMs);
      const check = () => {
        if (pc.connectionState === "connected") {
          done();
          resolve();
        } else if (pc.connectionState === "failed" || pc.connectionState === "closed") {
          done();
          reject(new IceNotEstablishedError(`${t("whip.refused")} ${probe.describe(pc)}`));
        }
      };
      pc.addEventListener("connectionstatechange", check);
      check();
    });
  }
}

/** Bitrate, size and frame rate ceilings of the video senders. */
export async function limitVideo(pc: RTCPeerConnection, { maxVideoKbps: kbps, maxHeight, maxFps }: ConnectOptions): Promise<void> {
  if (!kbps && !maxHeight && !maxFps) return;
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== "video") continue;
    const params = sender.getParameters();
    params.encodings = params.encodings?.length ? params.encodings : [{}];
    if (kbps) params.encodings[0].maxBitrate = kbps * 1000;
    if (maxFps) params.encodings[0].maxFramerate = maxFps;
    const scale = scaleDownFor(sender.track.getSettings?.().height, maxHeight);
    if (scale) params.encodings[0].scaleResolutionDownBy = scale;
    (params as RTCRtpSendParameters & { degradationPreference?: string }).degradationPreference = "maintain-framerate";
    await sender.setParameters(params).catch(() => undefined);
  }
}

/** `scaleResolutionDownBy` bringing a picture of `height` down to `maxHeight`; undefined when it already fits (never scales up). */
export function scaleDownFor(height: number | undefined, maxHeight: number | undefined): number | undefined {
  if (!height || !maxHeight || height <= maxHeight * 1.02) return undefined;
  return Math.round((height / maxHeight) * 1000) / 1000;
}

/**
 * H.264 first: hardware-encoded on Mac (VideoToolbox) and Windows, and the orchestrator ingests it without a VP8 decode.
 * Falls back to the browser default when H.264 is not offered.
 */
export function preferH264(tr: RTCRtpTransceiver): void {
  const caps = typeof RTCRtpSender !== "undefined" ? RTCRtpSender.getCapabilities?.("video") : null;
  if (!caps || typeof tr.setCodecPreferences !== "function") return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
  if (!h264.length) return;
  h264.sort((a, b) => h264Rank(a) - h264Rank(b));
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== "video/h264");
  try {
    tr.setCodecPreferences([...h264, ...rest]);
  } catch {
    /* keep the default order */
  }
}

/** Baseline/constrained-baseline (42xxxx) with packetization-mode=1 first: the profile every decoder accepts. */
const h264Rank = (c: RTCRtpCodec) =>
  (/profile-level-id=42/.test(c.sdpFmtpLine ?? "") ? 0 : 2) + (/packetization-mode=1/.test(c.sdpFmtpLine ?? "") ? 0 : 1);

/**
 * H.264 for the side that answers, once the answer is set: Chromium sends the first codec of the offer it received (VP8),
 * whatever the preferences and even when its own answer leaves that codec out. Does nothing when the other side has no H.264.
 */
export async function sendH264(sender: RTCRtpSender): Promise<void> {
  const params = sender.getParameters() as RTCRtpSendParameters & { encodings: (RTCRtpEncodingParameters & { codec?: RTCRtpCodec })[] };
  const codec = (params.codecs ?? []).filter((c) => c.mimeType.toLowerCase() === "video/h264").sort((a, b) => h264Rank(a) - h264Rank(b))[0];
  if (!codec || !params.encodings?.length) return;
  for (const e of params.encodings) e.codec = { mimeType: codec.mimeType, clockRate: codec.clockRate, sdpFmtpLine: codec.sdpFmtpLine };
  await sender.setParameters(params).catch(() => undefined);
}

/** Signaling errors that retrying cannot fix. */
export function classifySignalingError(e: unknown): Error {
  if (e instanceof ApiError) {
    if (e.status === 401 || e.status === 403) return new FatalError(t("whip.notAuthorized"));
    if (e.status === 409) return new FatalError(e.message, "conflict");
  }
  return e instanceof Error ? e : new Error(String(e));
}
