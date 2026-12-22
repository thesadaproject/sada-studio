/**
 * Shows the main process a small picture of the camera a few times a second during a live, so the server knows when the
 * imam takes place at the minbar: the stream itself shows the waiting screen at that moment.
 */
import { useEffect } from "react";
import { FRAME_HEIGHT, FRAME_WIDTH } from "@core/face/yunet";
import type { CompositedSource } from "@core/sources/compositor";

/** While the camera is hidden, the arrival must show within seconds; once on air, only the end is left to notice. */
const WAITING_MS = 333;
const ON_AIR_MS = 1_000;

export function useMinbarFace({ enabled, cameraOnAir, composited }: { enabled: boolean; cameraOnAir: boolean; composited: CompositedSource }): void {
  useEffect(() => {
    const api = window.studio?.face;
    if (!enabled || !api) return;
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    const canvas = document.createElement("canvas");
    canvas.width = FRAME_WIDTH;
    canvas.height = FRAME_HEIGHT;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    // The camera before anything is drawn over it, whichever capture it comes from.
    const off = composited.onRawChange((raw) => {
      video.srcObject = new MediaStream(raw.getVideoTracks());
      void video.play().catch(() => undefined);
    });
    let busy = false;
    const timer = window.setInterval(() => {
      if (busy || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      // whole picture, proportions kept, from the top left corner; the rest stays black
      const scale = Math.min(FRAME_WIDTH / video.videoWidth, FRAME_HEIGHT / video.videoHeight);
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
      ctx.drawImage(video, 0, 0, video.videoWidth * scale, video.videoHeight * scale);
      busy = true;
      api
        .look(new Uint8Array(ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT).data.buffer))
        .then((r) => {
          if (r.ok && !r.value) window.clearInterval(timer);
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, cameraOnAir ? ON_AIR_MS : WAITING_MS);
    return () => {
      window.clearInterval(timer);
      off();
      video.srcObject = null;
    };
  }, [enabled, cameraOnAir, composited]);
}
