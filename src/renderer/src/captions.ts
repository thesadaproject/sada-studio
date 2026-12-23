/** Captions of the khutba made on this computer: tells the main process about the live, and shows how it goes. */
import { useEffect, useState } from "react";
import { IDLE_CAPTIONS, type CaptionsStatus } from "@core/captions/protocol";
import { fill, str } from "./strings";

export function useCaptions({ live, muted }: { live: boolean; muted: boolean }): CaptionsStatus {
  const [status, setStatus] = useState<CaptionsStatus>(IDLE_CAPTIONS);
  useEffect(() => {
    const api = window.studio?.captions;
    if (!api) return;
    let changed = false;
    const off = api.onStatus((s) => {
      changed = true;
      setStatus(s);
    });
    void api.status().then((r) => r.ok && !changed && setStatus(r.value));
    return off;
  }, []);
  useEffect(() => {
    void window.studio?.captions?.live(live, muted);
  }, [live, muted]);
  useEffect(() => () => void window.studio?.captions?.live(false, false), []);
  return status;
}

export function captionsText({ state, progress }: CaptionsStatus): string | null {
  if (state === "idle") return null;
  if (state === "downloading") return fill(str.captions.downloading, { p: progress ?? 0 });
  return str.captions[state];
}
