/** Events of the live (long poll) and answers to the screens, on behalf of the studio window: the device secret stays here. */
import { ipcMain, type BrowserWindow } from "electron";
import type { SadaHttpApi } from "../core/api/sada-api";
import { ApiError } from "../core/errors";
import { t } from "../core/messages";
import { isDirectSession, LIVE_INVOKE_CHANNELS, parseDirectAnswer } from "./ipc-guards";
import { windowIpc } from "./ipc-result";

const WAIT_S = 20;

export function registerLiveEvents(getMain: () => BrowserWindow | null, kiosk: { api: Pick<SadaHttpApi, "getLiveEvents" | "answerScreen"> }): { dispose(): void } {
  const { handle } = windowIpc(getMain);
  let inFlight: AbortController | null = null;
  handle("live:events", (rev, direct) => {
    inFlight?.abort(); // the page was reloaded, or has something new to say
    inFlight = new AbortController();
    return kiosk.api.getLiveEvents(Number.isInteger(rev) ? (rev as number) : null, direct === true, WAIT_S, inFlight.signal);
  });
  handle("live:events-cancel", () => (inFlight?.abort(), null));
  handle("live:direct-answer", async (session, raw) => {
    const sdp = parseDirectAnswer(raw);
    if (!isDirectSession(session) || sdp === undefined) throw new ApiError(0, t("ipc.invalidResource"));
    await kiosk.api.answerScreen(session, sdp);
    return null;
  });
  return {
    dispose() {
      for (const channel of LIVE_INVOKE_CHANNELS) ipcMain.removeHandler(channel);
      inFlight?.abort();
    },
  };
}
