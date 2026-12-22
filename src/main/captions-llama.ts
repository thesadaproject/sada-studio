/**
 * Arabic to French on this computer: Hy-MT2 behind llama.cpp's own server, a child process on the processor only (no
 * Electron import). It listens on this computer alone, behind a key drawn at each start.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { setPriority } from "node:os";

const MAX_TOKENS = 200;
const TIMEOUT_MS = 12_000;
const LOAD_MS = 90_000;

export interface Translator {
  /** Resolved once it can translate; rejected when it never will. */
  ready: Promise<void>;
  /** French for a whole prompt; "" when the model did not answer in time. Rejected when the process is gone. */
  translate(prompt: string): Promise<string>;
  close(): void;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no free port"))));
    });
  });
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The options are those of the server's `translate.py`, whose answers must be the same. */
export function llamaArguments(model: string, threads: number, port: number): string[] {
  const t = String(threads);
  // --cache-ram 0: else it keeps the state of past prompts, up to 8 GB of them
  return ["-m", model, "--device", "none", "-ngl", "0", "-t", t, "-tb", t, "-c", "2048", "-np", "1", "--cache-ram", "0", "--host", "127.0.0.1", "--port", String(port)];
}

export class LlamaTranslator implements Translator {
  readonly ready: Promise<void>;
  private child: ChildProcess | null = null;
  private url = "";
  private closed = false;
  private readonly key = randomBytes(24).toString("hex");

  /** `trace`: where the running process is written down, to end it after a crash of the application. */
  constructor(private readonly o: { server: string; model: string; threads: number; trace: string }) {
    this.ready = this.start();
    this.ready.catch(() => this.close());
  }

  private get gone(): boolean {
    return this.closed || !this.child || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private async start(): Promise<void> {
    await endLeftover(this.o.trace);
    const port = await freePort();
    if (this.closed) throw new Error("closed");
    this.url = `http://127.0.0.1:${port}`;
    const args = llamaArguments(this.o.model, this.o.threads, port);
    // `nice` rather than a priority set afterwards: on Linux that would leave out the threads already started
    const [command, all] = process.platform === "win32" ? [this.o.server, args] : ["nice", ["-n", "10", this.o.server, ...args]];
    const child = spawn(command, all, { stdio: "ignore", windowsHide: true, env: { ...process.env, LLAMA_API_KEY: this.key } });
    this.child = child;
    child.on("error", () => this.close()); // it could not be run at all
    if (child.pid) {
      if (process.platform === "win32") lower(child.pid);
      writeFileSync(this.o.trace, JSON.stringify({ pid: child.pid, url: this.url, key: this.key }), { mode: 0o600 });
    }
    const limit = performance.now() + LOAD_MS;
    while (performance.now() < limit) {
      if (this.gone) throw new Error("llama-server ended while loading");
      const res = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(2_000) }).catch(() => null);
      if (res?.ok) return;
      await wait(200);
    }
    throw new Error("llama-server did not answer");
  }

  async translate(prompt: string): Promise<string> {
    let answer: unknown = null;
    try {
      const res = await fetch(`${this.url}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.key}` },
        body: JSON.stringify({ messages: [{ role: "user", content: prompt }], temperature: 0, max_tokens: MAX_TOKENS }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      answer = res.ok ? await res.json() : null;
    } catch {
      // too slow, or gone
    }
    if (this.gone) throw new Error("llama-server ended");
    return readTranslation(answer);
  }

  close(): void {
    this.closed = true;
    const child = this.child;
    this.child = null;
    if (!child) return;
    child.kill();
    rmSync(this.o.trace, { force: true });
  }
}

export function readTranslation(answer: unknown): string {
  const choice = (answer as { choices?: { finish_reason?: unknown; message?: { content?: unknown } }[] } | null)?.choices?.[0];
  // an answer cut by the limit is a model that lost the thread
  return choice && choice.finish_reason !== "length" && typeof choice.message?.content === "string" ? choice.message.content.trim() : "";
}

function lower(pid: number): void {
  try {
    setPriority(pid, 10);
  } catch {
    // stays at the normal priority
  }
}

/** The application crashed and left its translator, 2 GB of memory: only the one that answers to our key is ended. */
export async function endLeftover(trace: string): Promise<void> {
  let left: { pid?: unknown; url?: unknown; key?: unknown };
  try {
    left = JSON.parse(readFileSync(trace, "utf8")) as typeof left;
  } catch {
    return;
  }
  rmSync(trace, { force: true });
  if (typeof left.pid !== "number" || typeof left.key !== "string" || typeof left.url !== "string" || !left.url.startsWith("http://127.0.0.1:")) return;
  const ask = (key: string) => fetch(`${left.url as string}/v1/chat/completions`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: "{}", signal: AbortSignal.timeout(1_000) }).then((r) => r.status, () => 0);
  const [ours, other] = [await ask(left.key), await ask("other")];
  if (ours === 0 || ours === 401 || other !== 401) return;
  try {
    process.kill(left.pid);
  } catch {
    // already gone
  }
}
