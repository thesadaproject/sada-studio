/**
 * Electron utilityProcess entry for offline Quran recitation inference (`@tilawa/core/node` + `onnxruntime-node`).
 * Never touches the renderer or main event loop; telemetry is hard-disabled before any import executes.
 */
process.env.TILAWA_TELEMETRY = "0";

import { RecitationWorkerEngine, type WorkerInMessage } from "./recitation-engine";

const port = process.parentPort;

if (port) {
  const engine = new RecitationWorkerEngine((msg) => {
    try {
      port.postMessage(msg);
    } catch {
      // Parent process already closing.
    }
  });

  // The process state is unknown after an uncaught exception: leave, the supervisor starts a fresh one.
  process.on("uncaughtException", (err) => {
    const detail = err instanceof Error ? err.message : String(err);
    try {
      port.postMessage({ type: "log", message: `Recitation worker uncaughtException: ${detail}` });
    } catch {
      // ignore
    }
    // Leave the message time to reach the parent.
    setTimeout(() => process.exit(1), 50);
  });

  process.on("unhandledRejection", (reason) => {
    const detail = reason instanceof Error ? reason.message : String(reason);
    try {
      port.postMessage({ type: "log", message: `Recitation worker unhandledRejection: ${detail}` });
    } catch {
      // ignore
    }
  });

  port.on("message", (event) => {
    const data = event.data as WorkerInMessage | undefined;
    if (!data || typeof data !== "object" || typeof data.type !== "string") return;
    engine.handleMessage(data);
    if (data.type === "dispose") {
      // Give dispose a moment to release ONNX resources before exiting cleanly.
      setTimeout(() => process.exit(0), 50).unref();
    }
  });
}
