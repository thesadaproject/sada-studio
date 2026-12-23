/**
 * Renderer-side audio tap and React hook for real-time Quran recitation tracking.
 *
 * - Taps the broadcast programme audio (mic or mixed mic+screen+browser), following the track as it is replaced.
 * - Respects mute: when muted, no audio chunks are sent to the main/utility process.
 * - Tracks only when `recitationDemand` says so (publishing, and a banner to draw or screens to feed).
 * - Feeds Tilawa position events through `RecitationSmoother`: the recited word to the on-air subtitle
 *   (with the surah's text) and to the main process, which publishes it for the mosque's screens.
 */
import { useEffect, useRef, useState } from "react";
import type { RecitationDemand } from "@core/recitation/demand";
import { sameRecitationPosition } from "@core/recitation/publisher";
import { SurahFollower } from "@core/recitation/surah-follower";
import { RecitationSmoother } from "@core/recitation/smoother";
import { TrackFollower, type AudioTap, type TapReport } from "@core/recitation/track-follower";
import {
  INITIAL_RECITATION_STATUS,
  type RecitationPosition,
  type RecitationStatus,
  type RecitationTranslation,
  type VersePosition,
} from "@core/recitation/types";
import type { StudioSceneCompositor } from "@core/sources/compositor";
import { str } from "./strings";

const SILENCE_TICK_MS = 500;
const TRACK_CHECK_MS = 500;

/** Captures 16 kHz mono PCM chunks from one audio track via an AudioWorklet without affecting the broadcast. */
export class RecitationAudioTap implements AudioTap {
  private ctx: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private worklet: AudioWorkletNode | null = null;
  private sink: GainNode | null = null;
  private muted: boolean;
  private disposed = false;

  constructor(
    private readonly track: MediaStreamTrack,
    private readonly onChunk: (pcm: Float32Array) => void,
    muted: boolean,
  ) {
    this.muted = muted;
  }

  async start(report: TapReport): Promise<void> {
    if (this.disposed) return;
    try {
      const ctx = new AudioContext({ latencyHint: "interactive" });
      this.ctx = ctx;
      const workletUrl = new URL("./recitation-worklet.js", window.location.href).href;
      await ctx.audioWorklet.addModule(workletUrl);
      if (this.disposed) {
        await ctx.close().catch(() => undefined);
        return;
      }
      const source = ctx.createMediaStreamSource(new MediaStream([this.track]));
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
      report.ready();
    } catch (e) {
      if (!this.disposed) report.failed(e instanceof Error ? e.message : String(e));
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
  /** The Quran text is following this verse on the mosque's screens. */
  onScreens: boolean;
}

export interface UseRecitationOptions {
  demand: RecitationDemand;
  /** The audio track on air now (`CompositedSource.outputAudioTrack`). */
  audioTrack: () => MediaStreamTrack | null;
  /** True when the microphone is muted (muted -> no audio pushed). */
  muted: boolean;
  /** Someone else listens to the same sound (the captions of the khutba): keep the tap open. */
  listening: boolean;
  compositor: StudioSceneCompositor;
  /** Mosque setting: language of the on-air subtitle. */
  translation: RecitationTranslation;
}

function sameVerse(a: VersePosition | null, b: VersePosition | null): boolean {
  return a === b || (a !== null && b !== null && a.surah === b.surah && a.ayah === b.ayah);
}

/** Coordinates the recitation utility worker, the AudioWorklet tap, the smoother, and the compositor's verse. */
export function useRecitation({ demand, audioTrack, muted, listening, compositor, translation }: UseRecitationOptions): RecitationState {
  const [status, setStatus] = useState<RecitationStatus>(INITIAL_RECITATION_STATUS);
  const [verse, setVerse] = useState<VersePosition | null>(null);
  const [word, setWord] = useState<RecitationPosition | null>(null);
  const [textVersion, setTextVersion] = useState(0);
  const followerOfText = useRef<SurahFollower | null>(null);
  const [screens, setScreens] = useState(false);
  const [tapFailed, setTapFailed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const followerRef = useRef<TrackFollower<MediaStreamTrack> | null>(null);
  const mutedRef = useRef(muted);
  const audioTrackRef = useRef(audioTrack);
  useEffect(() => {
    audioTrackRef.current = audioTrack;
  });

  const enabled = demand.track && !unsupported;
  const tapped = enabled || listening;
  const activeVerse = enabled ? verse : null;
  const onAirWord = demand.banner && enabled ? word : null;

  // Asked once: on a computer that cannot run the model, nothing is ever started.
  useEffect(() => {
    let alive = true;
    void window.studio?.recitation?.status().then((s) => alive && setUnsupported(s.phase === "unsupported"));
    return () => {
      alive = false;
    };
  }, []);

  // The mosque uses the feature: the model is fetched ahead of time, so a live does not wait for the network.
  useEffect(() => {
    if (demand.prefetch && !unsupported) void window.studio?.recitation?.prefetch();
  }, [demand.prefetch, unsupported]);

  // The text of the surah being recited (and of the next one), fetched by the main process.
  useEffect(() => {
    const follower = new SurahFollower({
      load: async (surah) => {
        const r = await window.studio?.recitation?.surah(surah);
        return r?.ok ? r.value : null;
      },
      onChange: () => setTextVersion((n) => n + 1),
    });
    followerOfText.current = follower;
    return () => {
      followerOfText.current = null;
      follower.dispose();
    };
  }, []);

  // Keep the compositor synced with the recited word, the surah's text and the mosque's language setting.
  useEffect(() => {
    const text = onAirWord ? (followerOfText.current?.lookup(onAirWord.surah) ?? null) : null;
    compositor.setVerse(onAirWord && text !== "pending" ? { ...onAirWord, text, translation } : null);
  }, [compositor, onAirWord, translation, textVersion]);

  // Lifecycle of the worker session + smoother + event listener.
  useEffect(() => {
    const api = window.studio?.recitation;
    if (!enabled || !api) return;

    let alive = true;
    const smoother = new RecitationSmoother();
    let published: RecitationPosition | null = null;

    const apply = () => {
      if (!alive) return;
      const next = smoother.verse;
      setVerse((prev) => (sameVerse(prev, next) ? prev : next));
      const position = smoother.position;
      if (sameRecitationPosition(published, position)) return;
      published = position;
      setWord(position);
      api.publishPosition(position);
    };

    const off = api.onEvent((e) => {
      if (!alive) return;
      if (e.kind === "status") {
        setStatus(e.status);
        if (e.status.phase === "idle" || e.status.phase === "error") smoother.reset();
      } else if (e.kind === "position") {
        smoother.push(e.event, performance.now());
      } else {
        setScreens(e.active);
        return;
      }
      apply();
    });

    const timer = window.setInterval(() => {
      smoother.tick(performance.now());
      apply();
    }, SILENCE_TICK_MS);

    void api.start().catch((err: unknown) => {
      if (!alive) return;
      setStatus({ phase: "error", progress: null, error: err instanceof Error ? err.message : String(err) });
    });

    return () => {
      alive = false;
      window.clearInterval(timer);
      off();
      setVerse(null);
      setWord(null);
      setScreens(false);
      setStatus(INITIAL_RECITATION_STATUS);
      // The main process clears the screens when tracking stops.
      void api.stop().catch(() => undefined);
    };
  }, [enabled]);

  // The AudioWorklet tap follows the audio track on air while someone listens.
  useEffect(() => {
    const api = window.studio?.recitation;
    if (!tapped || !api) return;

    const follower = new TrackFollower<MediaStreamTrack>({
      track: () => audioTrackRef.current(),
      open: (track, startMuted, report) => {
        const tap = new RecitationAudioTap(
          track,
          (chunk) => {
            if (!mutedRef.current) api.pushAudio(chunk);
          },
          startMuted,
        );
        // A device unplugged: look for the replacement without waiting for the next check.
        track.addEventListener("ended", () => follower.sync(), { once: true });
        void tap.start(report);
        return tap;
      },
      onError: (detail) => {
        if (detail !== null) {
          console.error(`Recitation audio tap failed: ${detail}`);
          api.reportTapError(detail);
        }
        setTapFailed(detail !== null);
      },
    });
    followerRef.current = follower;
    follower.setMuted(mutedRef.current);
    follower.sync();
    const timer = window.setInterval(() => follower.sync(), TRACK_CHECK_MS);

    return () => {
      window.clearInterval(timer);
      follower.dispose();
      followerRef.current = null;
      setTapFailed(false);
    };
  }, [tapped]);

  // Propagate mute changes to the ref and active worklet immediately.
  useEffect(() => {
    mutedRef.current = muted;
    followerRef.current?.setMuted(muted);
  }, [muted]);

  const shown: RecitationStatus = unsupported
    ? { phase: "unsupported", progress: null, error: null }
    : !enabled
      ? INITIAL_RECITATION_STATUS
      : tapFailed
        ? { phase: "error", progress: null, error: str.regie.verseAudioFailed }
        : status;

  return { status: shown, verse: activeVerse, onScreens: screens && activeVerse !== null };
}
