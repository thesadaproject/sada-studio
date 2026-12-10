/**
 * Renderer-side audio tap and React hook for real-time Quran recitation tracking.
 *
 * - Taps the outgoing broadcast programme audio stream (mic or mixed mic+screen+browser).
 * - Respects mute: when muted, no audio chunks are sent to the main/utility process.
 * - Runs ONLY while the device is publishing (live, preview, or setup rehearsal) AND `overlays.verse.visible` is true.
 * - Feeds Tilawa position events through `RecitationSmoother` and pushes the smoothed `{ surah, ayah } | null`
 *   to `StudioSceneCompositor.setVerse(...)`.
 */
import { useEffect, useRef, useState } from "react";
import { RecitationSmoother } from "@core/recitation/smoother";
import { INITIAL_RECITATION_STATUS, type RecitationStatus, type VersePosition } from "@core/recitation/types";
import type { StudioSceneCompositor } from "@core/sources/compositor";

const SILENCE_TICK_MS = 500;

/** Captures 16 kHz mono PCM chunks from a broadcast MediaStream via an AudioWorklet without affecting the stream. */
export class RecitationAudioTap {
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private muted: boolean;
  private disposed = false;

  constructor(
    private readonly stream: MediaStream,
    private readonly onChunk: (pcm: Float32Array) => void,
    muted: boolean,
  ) {
    this.muted = muted;
  }

  async start(): Promise<void> {
    if (this.disposed || typeof AudioContext === "undefined") return;
    if (this.stream.getAudioTracks().length === 0) return;

    const ctx = new AudioContext({ latencyHint: "interactive" });
    this.ctx = ctx;
    try {
      const workletUrl = new URL("./recitation-worklet.js", window.location.href).href;
      await ctx.audioWorklet.addModule(workletUrl);
      if (this.disposed) {
        await ctx.close().catch(() => undefined);
        return;
      }
      const source = ctx.createMediaStreamSource(this.stream);
      const worklet = new AudioWorkletNode(ctx, "sada-recitation-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      // Silent sink ensures Chromium drives the AudioWorklet render graph without outputting sound locally.
      const sink = ctx.createGain();
      sink.gain.value = 0;

      worklet.port.postMessage({ muted: this.muted });
      worklet.port.onmessage = (event) => {
        if (this.disposed || this.muted) return;
        const data = event.data;
        if (data instanceof Float32Array && data.length > 0) this.onChunk(data);
      };

      source.connect(worklet);
      worklet.connect(sink);
      sink.connect(ctx.destination);

      this.source = source;
      this.worklet = worklet;
      this.sink = sink;
      if (ctx.state === "suspended") await ctx.resume().catch(() => undefined);
    } catch {
      this.dispose();
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    try {
      this.worklet?.port.postMessage({ muted });
    } catch {
      // ignore
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      if (this.worklet) this.worklet.port.onmessage = null;
      this.source?.disconnect();
      this.worklet?.disconnect();
      this.sink?.disconnect();
    } catch {
      // ignore
    }
    this.source = null;
    this.worklet = null;
    this.sink = null;
    const ctx = this.ctx;
    this.ctx = null;
    void ctx?.close().catch(() => undefined);
  }
}

export interface RecitationState {
  status: RecitationStatus;
  verse: VersePosition | null;
}

export interface UseRecitationOptions {
  /** True only while publishing (live, preview, or setup rehearsal) AND `overlays.verse.visible` is true. */
  enabled: boolean;
  /** Outgoing broadcast MediaStream carrying the programme audio. */
  stream: MediaStream | null;
  /** True when the microphone is muted (muted -> no audio pushed). */
  muted: boolean;
  compositor: StudioSceneCompositor;
}

function sameVerse(a: VersePosition | null, b: VersePosition | null): boolean {
  return a === b || (a !== null && b !== null && a.surah === b.surah && a.ayah === b.ayah);
}

/** Coordinates the recitation utility worker, the AudioWorklet tap, the smoother, and the compositor verse banner. */
export function useRecitation({ enabled, stream, muted, compositor }: UseRecitationOptions): RecitationState {
  const [status, setStatus] = useState<RecitationStatus>(INITIAL_RECITATION_STATUS);
  const [verse, setVerse] = useState<VersePosition | null>(null);
  const smootherRef = useRef<RecitationSmoother | null>(null);
  const tapRef = useRef<RecitationAudioTap | null>(null);
  const mutedRef = useRef(muted);

  const activeVerse = enabled ? verse : null;
  const activeStatus = enabled ? status : INITIAL_RECITATION_STATUS;

  // Keep compositor synced whenever the smoothed verse changes.
  useEffect(() => {
    compositor.setVerse(activeVerse);
  }, [compositor, activeVerse]);

  // Lifecycle of the worker session + smoother + event listener.
  useEffect(() => {
    const api = window.studio?.recitation;
    if (!enabled || !api) return;

    let alive = true;
    const smoother = new RecitationSmoother();
    smootherRef.current = smoother;

    const applyVerse = (next: VersePosition | null) => {
      if (!alive) return;
      setVerse((prev) => (sameVerse(prev, next) ? prev : next));
    };

    const off = api.onEvent((e) => {
      if (!alive) return;
      if (e.kind === "status") {
        setStatus(e.status);
        if (e.status.phase === "idle" || e.status.phase === "error") {
          smoother.reset();
          applyVerse(null);
        }
      } else if (e.kind === "position") {
        applyVerse(smoother.push(e.event, performance.now()));
      }
    });

    const timer = window.setInterval(() => {
      applyVerse(smoother.tick(performance.now()));
    }, SILENCE_TICK_MS);

    void api.start().catch((err: unknown) => {
      if (!alive) return;
      setStatus({ phase: "error", progress: null, error: err instanceof Error ? err.message : String(err) });
    });

    return () => {
      alive = false;
      window.clearInterval(timer);
      off();
      smoother.reset();
      smootherRef.current = null;
      setVerse(null);
      setStatus(INITIAL_RECITATION_STATUS);
      void api.stop().catch(() => undefined);
    };
  }, [enabled]);

  // Attach/detach the AudioWorklet tap on the outgoing programme audio stream while enabled.
  useEffect(() => {
    const api = window.studio?.recitation;
    if (!enabled || !stream || !api || stream.getAudioTracks().length === 0) {
      tapRef.current?.dispose();
      tapRef.current = null;
      return;
    }

    const tap = new RecitationAudioTap(
      stream,
      (chunk) => {
        if (!mutedRef.current) api.pushAudio(chunk);
      },
      mutedRef.current,
    );
    tapRef.current = tap;
    void tap.start();

    return () => {
      tap.dispose();
      if (tapRef.current === tap) tapRef.current = null;
    };
  }, [enabled, stream]);

  // Propagate mute changes to the ref and active worklet immediately.
  useEffect(() => {
    mutedRef.current = muted;
    tapRef.current?.setMuted(muted);
  }, [muted]);

  return { status: activeStatus, verse: activeVerse };
}
