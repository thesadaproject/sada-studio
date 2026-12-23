import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CAPTIONS_EVENT_CHANNELS,
  CAPTIONS_INVOKE_CHANNELS,
  CONTROL_EVENT_CHANNELS,
  CONTROL_INVOKE_CHANNELS,
  CONTROL_SEND_CHANNELS,
  FACE_INVOKE_CHANNELS,
  LIVE_INVOKE_CHANNELS,
  RECEIVER_EVENT_CHANNELS,
  RECEIVER_INVOKE_CHANNELS,
  RECITATION_EVENT_CHANNELS,
  RECITATION_INVOKE_CHANNELS,
  RECITATION_PORT_CHANNELS,
  RECITATION_SEND_CHANNELS,
  SOURCE_EVENT_CHANNELS,
  SOURCE_INVOKE_CHANNELS,
  SOURCE_SEND_CHANNELS,
} from "../src/main/ipc-guards";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const preload = read("src/preload/index.ts");
const mainFiles = ["src/main/ipc.ts", "src/main/sources.ts", "src/main/projector.ts", "src/main/control.ts", "src/main/locale.ts", "src/main/receiver.ts", "src/main/screen-approval.ts", "src/main/recitation.ts", "src/main/face.ts", "src/main/live-events.ts", "src/main/captions.ts"]
  .map(read)
  .join("\n");

const all = (re: RegExp, text: string) => [...text.matchAll(re)].map((m) => m[1]!);

describe("IPC channel whitelist", () => {
  it("exposes the local-sources channels in the preload, one method each, and nothing else for them", () => {
    const invoked = all(/ipcRenderer\.invoke\("(sources:[^"]+)"/g, preload);
    const sent = all(/ipcRenderer\.send\("(sources:[^"]+)"/g, preload);
    const listened = all(/ipcRenderer\.(?:on|removeListener)\("(sources:[^"]+)"/g, preload);
    expect(new Set(invoked)).toEqual(new Set(SOURCE_INVOKE_CHANNELS));
    expect(new Set(sent)).toEqual(new Set(SOURCE_SEND_CHANNELS));
    expect(new Set(listened)).toEqual(new Set(SOURCE_EVENT_CHANNELS));
  });

  it("has a main-process handler for every channel the preload invokes or sends (no dead call, no unlisted handler)", () => {
    const handled = new Set(all(/ipcMain\.(?:handle|on)\("([^"]+)"/g, mainFiles));
    // `handle("sources:...")` helper of sources.ts registers through ipcMain.handle.
    for (const c of all(/\bhandle\("(sources:[^"]+)"/g, mainFiles)) handled.add(c);
    // Same for the `handle<T>("control:...")` helper of control.ts, `handle("receiver:...")` of receiver.ts, and `handle("recitation:...")` of recitation.ts.
    for (const c of all(/\bhandle(?:<[^>]*>)?\("((?:control|receiver|recitation|face|captions|live):[^"]+)"/g, mainFiles)) handled.add(c);
    for (const c of [...all(/ipcRenderer\.invoke\("([^"]+)"/g, preload), ...all(/ipcRenderer\.send\("([^"]+)"/g, preload)]) {
      expect(handled.has(c), `no handler for ${c}`).toBe(true);
    }
    const sourceHandlers = [...handled].filter((c) => c.startsWith("sources:"));
    expect(new Set(sourceHandlers)).toEqual(new Set([...SOURCE_INVOKE_CHANNELS, ...SOURCE_SEND_CHANNELS]));
  });

  it("exposes the control channels (shortcuts, local API) in the preload, one method each, and nothing else for them", () => {
    expect(new Set(all(/ipcRenderer\.invoke\("(control:[^"]+)"/g, preload))).toEqual(new Set(CONTROL_INVOKE_CHANNELS));
    expect(new Set(all(/ipcRenderer\.send\("(control:[^"]+)"/g, preload))).toEqual(new Set(CONTROL_SEND_CHANNELS));
    expect(new Set(all(/ipcRenderer\.(?:on|removeListener)\("(control:[^"]+)"/g, preload))).toEqual(new Set(CONTROL_EVENT_CHANNELS));
    const main = read("src/main/control.ts");
    const handled = new Set([...all(/\bhandle(?:<[^>]*>)?\("(control:[^"]+)"/g, main), ...all(/ipcMain\.on\("(control:[^"]+)"/g, main)]);
    expect(handled).toEqual(new Set([...CONTROL_INVOKE_CHANNELS, ...CONTROL_SEND_CHANNELS]));
  });

  it("checks the sender of every control request, and sends them to the application window only", () => {
    const control = read("src/main/control.ts");
    expect(control).toMatch(/fromMain\(e\)/);
    expect(control).not.toMatch(/getAllWindows/);
  });

  it("exposes one channel for the face detection, for the application window only", () => {
    expect(all(/ipcRenderer\.\w+\("(face:[^"]+)"/g, preload)).toEqual([...FACE_INVOKE_CHANNELS]);
    expect(all(/\bhandle\("(face:[^"]+)"/g, read("src/main/face.ts"))).toEqual([...FACE_INVOKE_CHANNELS]);
  });

  it("exposes the live events channels, for the application window only", () => {
    expect(all(/ipcRenderer\.\w+\("(live:[^"]+)"/g, preload)).toEqual([...LIVE_INVOKE_CHANNELS]);
    expect(all(/\bhandle\("(live:[^"]+)"/g, read("src/main/live-events.ts"))).toEqual([...LIVE_INVOKE_CHANNELS]);
  });

  it("exposes the captions channels, for the application window only", () => {
    expect(new Set(all(/ipcRenderer\.invoke\("(captions:[^"]+)"/g, preload))).toEqual(new Set(CAPTIONS_INVOKE_CHANNELS));
    expect(new Set(all(/ipcRenderer\.(?:on|removeListener)\("(captions:[^"]+)"/g, preload))).toEqual(new Set(CAPTIONS_EVENT_CHANNELS));
    const captions = read("src/main/captions.ts");
    expect(new Set(all(/\bhandle\("(captions:[^"]+)"/g, captions))).toEqual(new Set(CAPTIONS_INVOKE_CHANNELS));
    expect(captions).not.toMatch(/getAllWindows/);
  });

  it("never exposes ipcRenderer itself", () => {
    expect(preload).not.toMatch(/exposeInMainWorld\("[^"]+",\s*ipcRenderer/);
    expect(preload).not.toMatch(/ipcRenderer\s*[,}]\s*$/m);
  });

  it("checks the sender of every local-sources request", () => {
    const sources = read("src/main/sources.ts");
    expect(sources).toMatch(/fromMain\(e\)/);
    // Frames go to the application window only, never to every window.
    expect(sources).not.toMatch(/getAllWindows/);
  });

  it("exposes the receiver channels in the preload, checks the sender, and never broadcasts to every window", () => {
    expect(new Set(all(/ipcRenderer\.invoke\("(receiver:[^"]+)"/g, preload))).toEqual(new Set(RECEIVER_INVOKE_CHANNELS));
    expect(new Set(all(/ipcRenderer\.(?:on|removeListener)\("(receiver:[^"]+)"/g, preload))).toEqual(new Set(RECEIVER_EVENT_CHANNELS));
    const receiver = read("src/main/receiver.ts");
    const handled = new Set([
      ...all(/\bhandle(?:<[^>]*>)?\("(receiver:[^"]+)"/g, receiver),
      ...all(/ipcMain\.handle\("(receiver:[^"]+)"/g, receiver),
    ]);
    expect(handled).toEqual(new Set(RECEIVER_INVOKE_CHANNELS));
    expect(receiver).toMatch(/fromMain\(e\)/);
    expect(receiver).not.toMatch(/getAllWindows/);
  });

  it("exposes the recitation channels in the preload, checks the sender, and never broadcasts to every window", () => {
    expect(new Set(all(/ipcRenderer\.invoke\("(recitation:[^"]+)"/g, preload))).toEqual(new Set(RECITATION_INVOKE_CHANNELS));
    expect(new Set(all(/ipcRenderer\.send\("(recitation:[^"]+)"/g, preload))).toEqual(new Set(RECITATION_SEND_CHANNELS));
    expect(new Set(all(/ipcRenderer\.postMessage\("(recitation:[^"]+)"/g, preload))).toEqual(new Set(RECITATION_PORT_CHANNELS));
    expect(new Set(all(/ipcRenderer\.(?:on|removeListener)\("(recitation:[^"]+)"/g, preload))).toEqual(new Set(RECITATION_EVENT_CHANNELS));
    const recitation = read("src/main/recitation.ts");
    const handled = new Set([
      ...all(/\bhandle(?:<[^>]*>)?\("(recitation:[^"]+)"/g, recitation),
      ...all(/ipcMain\.(?:handle|on)\("(recitation:[^"]+)"/g, recitation),
    ]);
    expect(handled).toEqual(new Set([...RECITATION_INVOKE_CHANNELS, ...RECITATION_SEND_CHANNELS, ...RECITATION_PORT_CHANNELS]));
    expect(recitation).toMatch(/fromMain\(e\)/);
    expect(recitation).not.toMatch(/getAllWindows/);
  });
});
