import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SadaHttpApi } from "../src/core/api/sada-api";
import { nemoDescription, type ModelFile } from "../src/core/captions/models";
import { endLeftover, llamaArguments, readTranslation } from "../src/main/captions-llama";
import { CaptionsModels } from "../src/main/captions-models";

const bytes = Buffer.from("weights ".repeat(1000));
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let dir: string;
let server: Server;
let base: string;
let handler: Parameters<typeof createServer>[1];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "captions-"));
  server = createServer((req, res) => handler!(req, res));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const file = (o: Partial<ModelFile> = {}): ModelFile => ({ path: "a__b/model.onnx", url: `${base}/model`, sha256: sha256(bytes), size: bytes.length, ...o });
const options = (onProgress: (p: number) => void = () => undefined) => ({ onProgress, gentle: () => false, signal: new AbortController().signal });

describe("downloading the models", () => {
  it("goes on where it stopped, checks the content, and completes the Arabic model", async () => {
    const ranges: (string | undefined)[] = [];
    handler = (req, res) => {
      ranges.push(req.headers.range);
      res.writeHead(206).end(bytes.subarray(3000));
    };
    mkdirSync(join(dir, "a__b"));
    writeFileSync(join(dir, "a__b/model.onnx.part"), bytes.subarray(0, 3000));
    const progress = vi.fn();
    await new CaptionsModels(dir, null, { files: [file({ finish: "nemo" })] }).fetch(options(progress));
    expect(ranges).toEqual(["bytes=3000-"]);
    expect(readFileSync(join(dir, "a__b/model.onnx"))).toEqual(Buffer.concat([bytes, nemoDescription()]));
    expect(existsSync(join(dir, "a__b/model.onnx.part"))).toBe(false);
    expect(progress).toHaveBeenLastCalledWith(99);
  });

  it("starts over when the server sends the whole file again", async () => {
    handler = (_req, res) => void res.writeHead(200).end(bytes);
    mkdirSync(join(dir, "a__b"));
    writeFileSync(join(dir, "a__b/model.onnx.part"), "old");
    await new CaptionsModels(dir, null, { files: [file()] }).fetch(options());
    expect(readFileSync(join(dir, "a__b/model.onnx"))).toEqual(bytes);
  });

  it("refuses a file that is not the expected one, and forgets it", async () => {
    handler = (_req, res) => void res.writeHead(200).end(Buffer.alloc(bytes.length));
    await expect(new CaptionsModels(dir, null, { files: [file()] }).fetch(options())).rejects.toThrow("unexpected content");
    expect(existsSync(join(dir, "a__b/model.onnx"))).toBe(false);
    expect(existsSync(join(dir, "a__b/model.onnx.part"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("unpacks the translation program, and is ready only then", async () => {
    mkdirSync(join(dir, "src/llama-b1"), { recursive: true });
    writeFileSync(join(dir, "src/llama-b1/llama-server"), "program");
    execFileSync("tar", ["-czf", join(dir, "llama.tar.gz"), "-C", join(dir, "src"), "llama-b1"]);
    const archive = readFileSync(join(dir, "llama.tar.gz"));
    handler = (_req, res) => void res.writeHead(200).end(archive);
    const root = join(dir, "models");
    const models = new CaptionsModels(root, file({ path: "llama/b1", finish: "archive", sha256: sha256(archive), size: archive.length }), { files: [] });
    for (const unusable of ["b0", "b1.unpacked"]) {
      mkdirSync(join(root, "llama", unusable), { recursive: true });
      writeFileSync(join(root, "llama", unusable, "llama-server"), "older build, or cut short");
    }
    expect(models.ready()).toBe(false);
    await models.fetch(options());
    expect(models.ready()).toBe(true);
    expect(models.server()).toBe(join(root, "llama/b1/llama-b1/llama-server"));
  });
});

describe("the translation program", () => {
  it("runs on the processor, for this computer only, without keeping past prompts", () => {
    const args = llamaArguments("/m.gguf", 3, 4242).join(" ");
    for (const part of ["-ngl 0", "--device none", "-t 3", "--cache-ram 0", "--host 127.0.0.1", "--port 4242"]) expect(args).toContain(part);
  });

  it("reads an answer, and none from a model that lost the thread", () => {
    expect(readTranslation({ choices: [{ finish_reason: "stop", message: { content: " Louange à Allah " } }] })).toBe("Louange à Allah");
    expect(readTranslation({ choices: [{ finish_reason: "length", message: { content: "Allah Allah Allah" } }] })).toBe("");
    expect(readTranslation(null)).toBe("");
  });

  it("ends the one a crash left behind, and no other program", async () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    const trace = join(dir, "trace.json");
    const leave = () => writeFileSync(trace, JSON.stringify({ pid: 4242, url: base, key: "ours" }));
    handler = (req, res) => void res.writeHead(req.headers.authorization === "Bearer ours" ? 400 : 401).end();
    leave();
    await endLeftover(trace);
    expect(kill).toHaveBeenCalledWith(4242);
    expect(existsSync(trace)).toBe(false);
    kill.mockClear();
    handler = (_req, res) => void res.writeHead(404).end(); // something else took the port since
    leave();
    await endLeftover(trace);
    await endLeftover(trace);
    expect(kill).not.toHaveBeenCalled();
    kill.mockRestore();
  });
});

describe("POST /studio/live/captions", () => {
  it("sends the report with the device's secret and understands every answer", async () => {
    const api = new SadaHttpApi();
    api.useDevice({ baseUrl: base, deviceId: "1", deviceSecret: "secret", mosque: { name: "", slug: "" } });
    const answer = (status: number, body = "{}", headers = {}) => {
      handler = (req, res) => {
        expect([req.url, req.headers.authorization]).toEqual(["/api/v1/studio/live/captions", "Bearer secret"]);
        res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(body);
      };
      return api.publishCaptions({ run: "c0ffee00" });
    };
    expect(await answer(200, '{"wanted":true,"warm":false,"translate":[]}')).toEqual({ kind: "ok", wanted: true, warm: false, translate: [] });
    expect(await answer(404)).toEqual({ kind: "unsupported" });
    expect(await answer(409)).toEqual({ kind: "refused" });
    expect(await answer(422)).toEqual({ kind: "invalid" });
    expect(await answer(429, "{}", { "Retry-After": "7" })).toEqual({ kind: "busy", retryAfterS: 7 });
    await expect(answer(500)).rejects.toThrow();
  });
});
