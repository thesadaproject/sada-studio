import type { ClientReport } from "../core/kiosk/supervisor";

/**
 * Writes the live session's story to the local log: each state change, and each new error once. The renderer used to
 * keep the reason of a failed start to itself (screen and heartbeat only), so a workstation that could not be reached
 * left nothing to read. Messages are the user-facing ones (no address, no secret) and are cut at 300 characters.
 */
export function createSessionLogger(write: (message: string) => void): (report: Pick<ClientReport, "sessionState" | "lastError">) => void {
  let state = "";
  let lastError = "";
  return (report) => {
    if (report.sessionState !== state) {
      state = report.sessionState;
      write(`Live session: ${state}.`);
    }
    const e = report.lastError;
    const key = e ? `${e.code}|${e.message}` : "";
    if (e && key !== lastError) write(`Live error [${e.code}]: ${e.message.slice(0, 300)}`);
    lastError = key;
  };
}
