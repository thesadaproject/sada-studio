/** Registers the captions of the khutba: the microphone comes from the recitation's tap, the setting from the server. */
import { app, ipcMain, utilityProcess, type BrowserWindow } from "electron";
import { cpus, totalmem } from "node:os";
import { join } from "node:path";
import type { SadaHttpApi } from "../core/api/sada-api";
import { llamaArchive, MODEL_FILES } from "../core/captions/models";
import { captionsSupported, captionThreads } from "../core/captions/support";
import type { KioskSupervisor } from "../core/kiosk/supervisor";
import { LlamaTranslator } from "./captions-llama";
import { CaptionsModels } from "./captions-models";
import { CaptionsService } from "./captions-service";
import { CAPTIONS_INVOKE_CHANNELS } from "./ipc-guards";
import { windowIpc } from "./ipc-result";
import { log } from "./log";
import type { RecitationSound } from "./recitation";

export interface CaptionsKiosk {
  api: Pick<SadaHttpApi, "publishCaptions">;
  supervisor: Pick<KioskSupervisor, "view" | "subscribe">;
}

export function registerCaptions(getMain: () => BrowserWindow | null, kiosk: CaptionsKiosk, sound: RecitationSound): { dispose(): void } {
  const { contents, handle } = windowIpc(getMain);
  const cores = cpus().length;
  const archive = llamaArchive(process.platform, process.arch);
  // Testing: a folder that already holds the models (nothing is fetched into it when it is complete).
  const folder = process.env.SADA_STUDIO_CAPTIONS_MODELS?.trim() || join(app.getPath("userData"), "captions");
  const models = new CaptionsModels(folder, archive);
  const threads = captionThreads(cores);
  const service = new CaptionsService({
    supported: archive !== null && captionsSupported({ platform: process.platform, arch: process.arch, cores, memory: totalmem() }),
    threads,
    models,
    spawn: () => utilityProcess.fork(join(__dirname, "captions-worker.js"), [], { serviceName: "Sada Captions" }),
    translator: () => {
      const server = models.server();
      if (!server) throw new Error("no llama-server");
      return new LlamaTranslator({ server, model: join(folder, MODEL_FILES.translation.path), threads, trace: join(app.getPath("userData"), "captions-llama.json") });
    },
    send: (body) => kiosk.api.publishCaptions(body),
    onStatus: (status) => contents()?.send("captions:status-changed", status),
    log,
  });

  const followSetting = () => service.setAllowed(kiosk.supervisor.view.captionsLocal);
  const unsubscribe = kiosk.supervisor.subscribe(followSetting);
  followSetting();
  // No sound any more: the page that was sending the live is gone (reload, crash).
  const unlisten = sound.listen((pcm) => (pcm ? service.push(pcm) : service.stop()));

  handle("captions:status", () => service.status);
  handle("captions:live", (live, muted) => {
    service.setMuted(muted === true);
    if (live === true) service.start();
    else service.stop();
    return null;
  });

  return {
    dispose() {
      for (const channel of CAPTIONS_INVOKE_CHANNELS) ipcMain.removeHandler(channel);
      unsubscribe();
      unlisten();
      service.dispose();
    },
  };
}
