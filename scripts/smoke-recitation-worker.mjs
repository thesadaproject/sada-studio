#!/usr/bin/env node
/**
 * Headless Node sanity check for the compiled `out/main/recitation-worker.js` CJS bundle.
 * Shims `process.parentPort` with an in-process EventEmitter, loads the actual built worker,
 * streams a 16 kHz WAV file in 100 ms chunks, and verifies that `@tilawa/core/node` +
 * `onnxruntime-node` load from the CJS bundle and emit locked recitation positions.
 *
 * Usage:
 *   node scripts/smoke-recitation-worker.mjs <wavPath> <cacheDir> [maxSeconds]
 */
process.env.TILAWA_TELEMETRY = "0";

import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { readWav } from "@tilawa/core/node";

const [wavArg, cacheArg, maxSecArg] = process.argv.slice(2);
if (!wavArg || !cacheArg) {
  console.error("Usage: node scripts/smoke-recitation-worker.mjs <wavPath> <cacheDir> [maxSeconds]");
  process.exit(2);
}

const wavPath = resolve(wavArg);
const cacheDir = resolve(cacheArg);
const maxSeconds = maxSecArg ? Number(maxSecArg) : 45;

// Shim Electron's utilityProcess `process.parentPort` before requiring the compiled CJS worker.
const toWorker = new EventEmitter();
const fromWorker = new EventEmitter();
process.parentPort = {
  on: (ev, fn) => toWorker.on(ev, fn),
  postMessage: (msg) => fromWorker.emit("message", msg),
};

const require = createRequire(import.meta.url);
require("../out/main/recitation-worker.js");

const statuses = [];
const positions = [];
let listeningResolve;
const listeningReady = new Promise((r) => {
  listeningResolve = r;
});

fromWorker.on("message", (msg) => {
  if (msg.type === "log") {
    console.log("[worker log]", msg.message);
  } else if (msg.type === "status") {
    statuses.push(msg.status);
    if (msg.status.phase === "listening") listeningResolve();
    if (msg.status.phase === "error") {
      console.error("[worker error]", msg.status.error);
      process.exit(1);
    }
  } else if (msg.type === "position") {
    positions.push(msg.event);
  }
});

toWorker.emit("message", { data: { type: "start", cacheDir } });
await listeningReady;

const { samples, sampleRate } = await readWav(wavPath);
if (sampleRate !== 16000) {
  console.error(`Expected 16000 Hz WAV, got ${sampleRate}`);
  process.exit(1);
}

const limit = Math.min(samples.length, Math.floor(maxSeconds * sampleRate));
const chunkSamples = 1600; // 100 ms
const t0 = performance.now();

for (let i = 0; i < limit; i += chunkSamples) {
  const slice = samples.subarray(i, Math.min(limit, i + chunkSamples));
  toWorker.emit("message", { data: { type: "audio", pcm: slice } });
  // Pace faster-than-real-time bursts slightly so the worker's 20-chunk backpressure cap is not hit.
  if ((i / chunkSamples) % 10 === 9) {
    await new Promise((r) => setTimeout(r, 60));
  }
}

// Wait briefly for queued inference chunks to finish.
await new Promise((r) => setTimeout(r, 1500));
const elapsedMs = Math.round(performance.now() - t0);

const locked = positions.filter((p) => p.state === "locked" && p.best && p.best.confidence >= 0.55);
const uniqueAyahs = [];
for (const p of locked) {
  const key = `${p.best.surah}:${p.best.ayah}`;
  if (uniqueAyahs.at(-1) !== key) uniqueAyahs.push(key);
}

console.log(`Processed ${(limit / sampleRate).toFixed(1)}s audio in ${elapsedMs}ms`);
console.log(`Statuses: ${statuses.map((s) => (s.progress !== null ? `${s.phase}(${s.progress}%)` : s.phase)).join(" -> ")}`);
console.log(`Position events: ${positions.length} total, ${locked.length} qualifying locked`);
console.log(`Detected ayahs: ${uniqueAyahs.join(", ")}`);

toWorker.emit("message", { data: { type: "stop" } });
if (locked.length === 0) {
  console.error("Expected at least one locked position event.");
  process.exit(1);
}
process.exit(0);
