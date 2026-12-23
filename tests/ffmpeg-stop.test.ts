import { afterEach, describe, expect, it } from "vitest";
import { killFfmpeg, nodeCalibrationIo, spawnFfmpeg, stopFfmpeg } from "../src/main/ffmpeg-io";

/** Node stands in for ffmpeg: a real child process, which says when it is ready and how it takes the signal. */
const started = (script: string) =>
  new Promise<{ exited: Promise<number | null> }>((resolve) => {
    const p = spawnFfmpeg(process.execPath)(["-e", `${script}; setInterval(() => {}, 1000); console.error("ready")`]);
    const exited = new Promise<number | null>((r) => p.onExit(r));
    p.onLine((l) => l === "ready" && resolve({ exited }));
  });

describe("ffmpeg on quit", () => {
  afterEach(killFfmpeg);

  it("returns at once when none runs", async () => {
    await stopFfmpeg(60_000);
  });

  it.skipIf(process.platform === "win32")("lets ffmpeg finish by itself", async () => {
    const p = await started(`process.on("SIGTERM", () => setTimeout(() => process.exit(7), 100))`);
    await stopFfmpeg(60_000);
    expect(await p.exited).toBe(7);
  });

  it.skipIf(process.platform === "win32")("kills one that ignores the request, after the grace period", async () => {
    const p = await started(`process.on("SIGTERM", () => {})`);
    const at = Date.now();
    await stopFfmpeg(200);
    expect(Date.now() - at).toBeGreaterThanOrEqual(190);
    expect(await p.exited).toBeNull();
  });

  it("stops a calibration run too", async () => {
    const run = nodeCalibrationIo(process.execPath).runFfmpeg(["-e", "setInterval(() => {}, 1000)"]);
    await stopFfmpeg(60_000);
    expect((await run).code).toBeNull();
  });

  it("does not wait for an ffmpeg that could not start", async () => {
    await nodeCalibrationIo("/nonexistent/ffmpeg").runFfmpeg([]);
    await stopFfmpeg(60_000);
  });
});
