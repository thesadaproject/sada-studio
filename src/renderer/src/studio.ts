import { AudioSourceMix } from "@core/audio/source-mix";
import { CameraSource } from "@core/sources/camera";
import { CompositedSource, StudioSceneCompositor } from "@core/sources/compositor";
import { IpCameraSource } from "@core/sources/ip-camera";
import { SourceRegistry } from "@core/sources/registry";
import { RoutingSource } from "@core/sources/routing";
import { ScreenSource } from "@core/sources/screen";
import { SharedOutputSource } from "@core/sources/shared-output";
import { BroadcastSession } from "@core/session/broadcast-session";
import { WhipTransport } from "@core/transport/whip";
import { bridge, previewWhipSignaling, whipSignaling } from "./bridge";
import { MsePlayer } from "./mse-player";

/** Available sources: PC camera, IP camera + local mic, and desktop screen share. */
export const sources = new SourceRegistry()
  .register("camera", () => new CameraSource())
  .register("ip-camera", () => new IpCameraSource(() => new MsePlayer()))
  // The chosen screen or window is told to the main process just before capturing: it answers `getDisplayMedia` with it.
  .register("screen", () => new ScreenSource(undefined, (id) => bridge.sources.screen.select(id)));

/**
 * Assembly: the source chosen in the settings is the same for the preview, manual live and schedule.
 */
export function createBroadcast(): {
  session: BroadcastSession;
  /** The web control room's preview: the same picture, to the preview endpoint, only while the server asks. */
  previewSession: BroadcastSession;
  previewSource: SharedOutputSource;
  source: RoutingSource;
  composited: CompositedSource;
  compositor: StudioSceneCompositor;
  audioMix: AudioSourceMix;
} {
  // A shared screen the operator stops sharing must not end the live: the UI goes back to the camera instead.
  const source = new RoutingSource(
    Object.fromEntries(sources.ids().map((id) => [id, sources.create(id)])),
    "camera",
    new Set(["screen"]),
  );
  // The programme's pictures come through the main process (it holds the device secret and renders the template pages).
  const compositor = new StudioSceneCompositor({
    io: {
      logo: (etag) => bridge.regie.logo(etag),
      sceneImage: (id, setup, etag) => bridge.regie.sceneImage(id, setup, etag),
      screen: (id, setup, etag) => bridge.regie.screen(id, setup, etag),
      render: (req) => bridge.sources.scene.render(req),
    },
  });
  // Microphone + sound of the shared screen and of the web page: the live swaps its audio sender to the mix when one is audible.
  const audioMix = new AudioSourceMix();
  const composited = new CompositedSource(source, compositor, { audioMix });
  const session = new BroadcastSession({
    source: composited,
    transportFactory: () => new WhipTransport({ signaling: whipSignaling, attempts: 2 }),
    connect: { maxVideoKbps: 4500 },
  });
  const previewSource = new SharedOutputSource(composited);
  const previewSession = new BroadcastSession({
    source: previewSource,
    transportFactory: () => new WhipTransport({ signaling: previewWhipSignaling }),
    // a monitor, not the broadcast: a lighter stream is enough to see the scenes and the overlays
    connect: { maxVideoKbps: 1500, maxHeight: 540 },
  });
  return { session, previewSession, previewSource, source, composited, compositor, audioMix };
}
