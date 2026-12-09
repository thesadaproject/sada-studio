import { useEffect, useState } from "react";
import type { AppMode } from "@core/receiver/mode";
import { str } from "../strings";
import { Card, Kicker } from "../ui";
import { ModeChoiceGroup, ReceiverSetupForm } from "./ReceiverSetupForm";

export function ModeSettings({ locked, defaultInstance }: { locked: boolean; defaultInstance: string }) {
  const [selected, setSelected] = useState<AppMode>("studio");
  const [pairedBaseUrl, setPairedBaseUrl] = useState("");

  useEffect(() => {
    let alive = true;
    void window.studio.kiosk.get().then(
      (snap) => {
        if (alive && snap.baseUrl) setPairedBaseUrl(snap.baseUrl);
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, []);

  return (
    <Card className="grid gap-3.5">
      <div>
        <Kicker>{str.receiver.kicker}</Kicker>
        <ModeChoiceGroup value={selected} disabled={locked} onChange={setSelected} />
        {locked && <p className="mb-0 mt-2 text-[0.82rem] text-muted">{str.sources.lockedLive}</p>}
      </div>
      {selected === "receiver" && !locked && (
        <div className="border-t border-line pt-3.5">
          <ReceiverSetupForm
            compact
            fallbackInstance={pairedBaseUrl || defaultInstance}
            onCancel={() => setSelected("studio")}
          />
        </div>
      )}
    </Card>
  );
}
