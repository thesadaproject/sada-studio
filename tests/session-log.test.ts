import { describe, expect, it } from "vitest";
import { createSessionLogger } from "../src/main/session-log";

describe("session log", () => {
  it("writes each state change and each new error once, however often the report repeats", () => {
    const lines: string[] = [];
    const feed = createSessionLogger((m) => lines.push(m));
    const err = { code: "session", message: "WebRTC link not established in time. ICE diagnostics: state checking/complete." };
    feed({ sessionState: "idle", lastError: null });
    feed({ sessionState: "connecting", lastError: null });
    feed({ sessionState: "connecting", lastError: null }); // the 10 s heartbeat repeats the same report
    feed({ sessionState: "error", lastError: err });
    feed({ sessionState: "error", lastError: err });
    expect(lines).toEqual([
      "Live session: idle.",
      "Live session: connecting.",
      "Live session: error.",
      `Live error [session]: ${err.message}`,
    ]);
  });

  it("logs a different error, and the same one again after a success cleared it", () => {
    const lines: string[] = [];
    const feed = createSessionLogger((m) => lines.push(m));
    feed({ sessionState: "error", lastError: { code: "capture", message: "a" } });
    feed({ sessionState: "error", lastError: { code: "capture", message: "b" } });
    feed({ sessionState: "live", lastError: null });
    feed({ sessionState: "error", lastError: { code: "capture", message: "b" } });
    expect(lines.filter((l) => l.startsWith("Live error"))).toEqual(["Live error [capture]: a", "Live error [capture]: b", "Live error [capture]: b"]);
  });

  it("cuts a very long message", () => {
    const lines: string[] = [];
    createSessionLogger((m) => lines.push(m))({ sessionState: "error", lastError: { code: "x", message: "y".repeat(2000) } });
    expect(lines[1]!.length).toBeLessThan(330);
  });
});
