import { useState } from "react";
import { ReceiverSetupForm } from "../components/ReceiverSetupForm";
import { str } from "../strings";
import { Brand, Btn, ErrorBox } from "../ui";

/**
 * Shown in receiver mode when no server address is saved yet, or when the operator chose
 * "Change address or screen" after pressing `Ctrl+Shift+R`.
 */
export function ReceiverSetupScreen() {
  const r = str.receiver;
  const [confirmBack, setConfirmBack] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState("");

  const switchBack = async () => {
    setError("");
    setSwitching(true);
    const res = await window.studio.receiver.switchToStudio();
    setSwitching(false);
    if (!res.ok) setError(res.message);
  };

  return (
    <div className="flex min-h-screen items-center justify-center px-4 py-10">
      <div className="w-full max-w-[540px]">
        <div className="mb-5 text-center">
          <Brand />
          <p className="m-0 font-serif text-[2rem] leading-none text-deeper">
            {str.app.name} <span className="text-green">{r.badge}</span>
          </p>
        </div>
        <section className="grid gap-4 rounded-[10px] border border-line bg-white p-6.5">
          <ReceiverSetupForm />
          <div className="border-t border-line pt-3.5">
            {!confirmBack ? (
              <Btn variante="ghost" disabled={switching} onClick={() => setConfirmBack(true)}>
                {r.backToStudio}
              </Btn>
            ) : (
              <div className="grid gap-2.5 rounded-lg bg-paper-2 p-3">
                <p className="m-0 text-[0.9rem] font-semibold text-deeper">{r.backConfirmTitle}</p>
                {error && <ErrorBox>{error}</ErrorBox>}
                <div className="flex flex-wrap gap-2">
                  <Btn variante="plein" disabled={switching} onClick={() => void switchBack()}>
                    {r.backConfirmYes}
                  </Btn>
                  <Btn variante="ghost" disabled={switching} onClick={() => setConfirmBack(false)}>
                    {r.backConfirmNo}
                  </Btn>
                </div>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
