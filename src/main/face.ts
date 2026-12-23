/** Registers the imam's arrival at the minbar: pictures from the studio window, durations to the server. */
import { ipcMain, utilityProcess, type BrowserWindow } from "electron";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import modelPath from "./models/face_detection_yunet_2023mar.onnx?asset";
import type { SadaHttpApi } from "../core/api/sada-api";
import { recitationSupported } from "../core/recitation/support";
import { FaceService } from "./face-service";
import { FACE_INVOKE_CHANNELS, parseFaceFrame } from "./ipc-guards";
import { windowIpc } from "./ipc-result";
import { log } from "./log";

export function registerFace(getMain: () => BrowserWindow | null, kiosk: { api: Pick<SadaHttpApi, "publishFace"> }): { dispose(): void } {
  const { handle } = windowIpc(getMain);
  const service = new FaceService({
    spawn: () => utilityProcess.fork(join(__dirname, "face-worker.js"), [], { serviceName: "Sada Face" }),
    model: () => readFileSync(modelPath),
    send: (report) => kiosk.api.publishFace(report),
    log,
    supported: recitationSupported(process.platform, process.arch), // same inference runtime
  });
  handle("face:look", (raw) => {
    const rgba = parseFaceFrame(raw);
    return rgba ? service.look(rgba) : false;
  });
  return {
    dispose() {
      for (const channel of FACE_INVOKE_CHANNELS) ipcMain.removeHandler(channel);
      service.dispose();
    },
  };
}
