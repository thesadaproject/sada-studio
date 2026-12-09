import { useKiosk, useLocale } from "./hooks";
import { PairScreen } from "./screens/PairScreen";
import { ProjectorScreen } from "./screens/ProjectorScreen";
import { ReceiverSetupScreen } from "./screens/ReceiverSetupScreen";
import { StudioScreen } from "./screens/StudioScreen";

/** No login or password: either the device is paired and working, or it asks to be paired (or configures a receiver). */
export function App() {
  useLocale(); // re-renders the whole tree when the language changes (no remount: a live in progress goes on)
  if (location.hash === "#projector") return <ProjectorScreen />;
  if (location.hash === "#receiver-setup") return <ReceiverSetupScreen />;
  return <Operator />;
}

function Operator() {
  const kiosk = useKiosk();
  if (!kiosk) return <div className="min-h-screen" aria-busy="true" />;
  if (kiosk.phase === "unpaired" || kiosk.phase === "pairing" || kiosk.phase === "revoked") return <PairScreen kiosk={kiosk} />;
  return <StudioScreen kiosk={kiosk} />;
}
