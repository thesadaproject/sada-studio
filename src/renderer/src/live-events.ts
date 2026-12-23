/**
 * While live: follows the server's events, so a scene taken in the web control room changes the picture at once, and
 * sends the picture straight to the mosque's screens that ask for it (see docs/direct-screens.md).
 */
import { useEffect, useMemo, useState } from "react";
import { LiveEventsLoop } from "@core/live/live-events";
import { pollStatus } from "@core/regie/thunks";
import type { BroadcastSession } from "@core/session/broadcast-session";
import type { SessionStatus } from "@core/session/machine";
import { DirectScreens } from "@core/transport/direct-screens";
import type { StreamProfile } from "@core/stream/profile";
import { unwrap } from "./bridge";
import type { RegieStore } from "./store";

export interface LiveEventsProps {
  session: BroadcastSession;
  status: SessionStatus;
  store: RegieStore;
  /** What the live publishes is the programme composed here, and not a rehearsal. */
  composed: boolean;
  profile: StreamProfile;
}

export function useLiveEvents({ session, status, store, composed, profile }: LiveEventsProps): void {
  const [available, setAvailable] = useState(true);
  const screens = useMemo(
    () =>
      new DirectScreens({
        signaling: {
          answer: async (id, sdp) => void unwrap(await window.studio.live.answerScreen(id, sdp)),
          refuse: async (id) => void unwrap(await window.studio.live.answerScreen(id, null)),
        },
        outgoing: () => session.outgoing,
        onAvailable: setAvailable,
      }),
    [session],
  );
  const loop = useMemo(
    () =>
      new LiveEventsLoop({
        poll: async (rev, direct) => unwrap(await window.studio.live.events(rev, direct)),
        cancel: () => void window.studio.live.cancelEvents(),
        rev: () => store.getState().regie.rev,
        refresh: () => store.dispatch(pollStatus()),
        onOffer: (id, sdp) => void screens.offer(id, sdp),
        onClosed: (id) => screens.close(id),
        onNotPublishing: () => screens.closeAll(),
      }),
    [store, screens],
  );

  // The broadcast link may drop and come back: the screens on the local network keep their picture meanwhile.
  const onAir = status === "live" || status === "reconnecting";
  const serving = onAir && composed;
  // New screens wait until the broadcast itself is up: it always comes first.
  const accepting = status === "live" && composed && available;

  useEffect(() => screens.setLimits({ maxVideoKbps: profile.uplinkKbps, maxHeight: profile.height, maxFps: profile.fps }), [screens, profile]);
  useEffect(() => loop.setDirect(accepting), [loop, accepting]);
  useEffect(() => {
    if (!onAir) return;
    loop.start();
    return () => loop.stop();
  }, [loop, onAir]);
  useEffect(() => {
    if (!serving) return;
    const offTracks = session.onOutgoingChange((s) => screens.replaceTracks(s));
    let last = session.snapshot.stats;
    const offStats = session.subscribe(({ stats }) => {
      if (stats === last) return;
      last = stats;
      screens.sample(stats.cpuLimited === true);
    });
    const leave = () => screens.closeAll();
    window.addEventListener("pagehide", leave); // the application quits or the page is reloaded
    return () => {
      offTracks();
      offStats();
      window.removeEventListener("pagehide", leave);
      screens.closeAll();
    };
  }, [session, screens, serving]);
  useEffect(() => () => screens.dispose(), [screens]);
}
