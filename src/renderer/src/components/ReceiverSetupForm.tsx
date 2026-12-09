import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { DiscoveredStudio, DiscoverySnapshot } from "@core/receiver/discovery";
import { pickReceiverDisplay, type AppMode } from "@core/receiver/mode";
import type { ProjectorDisplay } from "@shared/ipc";
import { loadPrefs, savePrefs } from "../prefs";
import { fill, str } from "../strings";
import { Btn, ErrorBox, Field, inputClass, selectClass } from "../ui";

export function ModeChoiceGroup({
  value,
  disabled = false,
  onChange,
}: {
  value: AppMode;
  disabled?: boolean;
  onChange: (mode: AppMode) => void;
}) {
  const r = str.receiver;
  const options: readonly { mode: AppMode; label: string }[] = [
    { mode: "studio", label: r.choiceStudio },
    { mode: "receiver", label: r.choiceReceiver },
  ];
  return (
    <div role="radiogroup" aria-label={r.choiceLabel} className="grid gap-2">
      {options.map((opt) => {
        const active = value === opt.mode;
        return (
          <button
            key={opt.mode}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(opt.mode)}
            className={`flex w-full cursor-pointer items-center gap-3 rounded-[9px] border px-3.5 py-2.5 text-left text-[0.93rem] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
              active ? "border-deep bg-paper-2 text-deeper" : "border-line bg-white text-ink hover:bg-paper-2/50"
            }`}
          >
            <span
              aria-hidden="true"
              className={`grid size-4 shrink-0 place-items-center rounded-full border ${
                active ? "border-deep bg-deep" : "border-[#b8ae97] bg-white"
              }`}
            >
              {active && <span className="size-1.5 rounded-full bg-white" />}
            </span>
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface ReceiverSetupFormProps {
  /** Initial fallback address (from Studio pairing or saved prefs) when receiver mode has no saved URL yet. */
  fallbackInstance?: string;
  /** Optional cancel callback (shown in Studio Settings before switching). */
  onCancel?: () => void;
  /** Compact layout without duplicate H1 when embedded inside the Settings panel. */
  compact?: boolean;
}

/**
 * Receiver setup step:
 * 1. Browses `_sada._tcp` on the LAN for up to 10 s (1 result -> proposal, >1 -> list, 0 -> manual entry).
 * 2. Validates / saves the server base URL and chosen display, then opens `<base>/ecran[?hint=<slug>]`.
 */
export function ReceiverSetupForm({ fallbackInstance = "", onCancel, compact = false }: ReceiverSetupFormProps) {
  const r = str.receiver;
  const p = str.pair;
  const [instance, setInstance] = useState(() => fallbackInstance || loadPrefs().instance);
  const [displays, setDisplays] = useState<ProjectorDisplay[]>([]);
  const [displayId, setDisplayId] = useState<number | null>(null);
  const [discovery, setDiscovery] = useState<DiscoverySnapshot>({ searching: true, studios: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const edited = useRef(false);

  const refreshDisplays = useCallback(() => {
    void window.studio.receiver.displays().then(setDisplays, () => undefined);
  }, []);

  const requestDiscovery = useCallback((isAlive?: () => boolean) => {
    void window.studio.receiver.startDiscovery().then((res) => {
      if (isAlive && !isAlive()) return;
      if (!res.ok) {
        setDiscovery({ searching: false, studios: [] });
        return;
      }
      setDiscovery(res.value);
      if (!edited.current && res.value.studios.length === 1) {
        setInstance(res.value.studios[0]!.baseUrl);
      }
    });
  }, []);

  const startScan = useCallback(() => {
    setDiscovery((cur) => ({ searching: true, studios: cur.studios }));
    requestDiscovery();
  }, [requestDiscovery]);

  useEffect(() => {
    let alive = true;
    void window.studio.receiver.get().then((cfg) => {
      if (!alive) return;
      if (cfg.baseUrl && !edited.current) setInstance(cfg.baseUrl);
      if (cfg.displayId !== null) setDisplayId(cfg.displayId);
    });
    void window.studio.receiver.displays().then((list) => {
      if (alive) setDisplays(list);
    }, () => undefined);
    const off = window.studio.receiver.onDiscovery((snap) => {
      if (!alive) return;
      setDiscovery(snap);
      if (!edited.current && snap.studios.length === 1) {
        setInstance(snap.studios[0]!.baseUrl);
      }
    });
    requestDiscovery(() => alive);
    return () => {
      alive = false;
      off();
      void window.studio.receiver.stopDiscovery();
    };
  }, [requestDiscovery]);

  const chosenDisplay = pickReceiverDisplay(displays, displayId);

  const displayLabel = (d: ProjectorDisplay) =>
    `${fill(str.projector.screenName, { n: d.index, w: d.width, h: d.height })} — ${
      d.external ? str.projector.external : str.projector.primary
    }`;

  const activate = async (target: { baseUrl: string; hint: string | null; discovered: boolean }) => {
    setError("");
    setBusy(true);
    const res = await window.studio.receiver.activate({
      baseUrl: target.baseUrl,
      hint: target.hint,
      displayId: chosenDisplay?.id ?? displayId,
      discovered: target.discovered,
    });
    setBusy(false);
    if (res.ok) {
      savePrefs({ ...loadPrefs(), instance: res.value.baseUrl });
    } else {
      setError(res.message);
    }
  };

  const useStudio = (studio: DiscoveredStudio) => {
    edited.current = true;
    setInstance(studio.baseUrl);
    void activate({ baseUrl: studio.baseUrl, hint: studio.slug, discovered: true });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = instance.trim();
    const matched =
      discovery.studios.length === 1 && discovery.studios[0]!.baseUrl === trimmed ? discovery.studios[0]! : null;
    void activate({
      baseUrl: trimmed,
      hint: matched ? matched.slug : null,
      discovered: matched !== null,
    });
  };

  return (
    <form onSubmit={submit} className="grid gap-3.5">
      {!compact && (
        <div>
          <h1 className="mb-1 font-serif text-[1.55rem] font-normal text-deeper">{r.title}</h1>
          <p className="m-0 text-[0.9rem] text-muted">{r.intro}</p>
        </div>
      )}
      {compact && <p className="m-0 text-[0.88rem] text-muted">{r.intro}</p>}

      {discovery.studios.length === 1 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[9px] border border-green/40 bg-[#eef5f0] px-3.5 py-3">
          <p className="m-0 text-[0.92rem] font-semibold text-deeper">
            {fill(r.foundOne, { mosque: discovery.studios[0]!.mosque })}
          </p>
          <Btn
            variante="plein"
            disabled={busy}
            onClick={() => useStudio(discovery.studios[0]!)}
            className="min-h-9 px-3.5 py-1.5 text-[0.9rem]"
          >
            {r.use}
          </Btn>
        </div>
      )}

      {discovery.studios.length > 1 && (
        <div className="grid gap-2 rounded-[9px] border border-green/40 bg-[#eef5f0] p-3.5">
          <p className="m-0 text-[0.88rem] font-semibold text-deeper">{r.foundMany}</p>
          <ul className="m-0 grid list-none gap-2 p-0">
            {discovery.studios.map((studio) => (
              <li
                key={`${studio.baseUrl}|${studio.slug}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-white px-3 py-2"
              >
                <div className="min-w-0">
                  <p className="m-0 truncate text-[0.92rem] font-semibold text-deeper">{studio.mosque}</p>
                  <p className="m-0 truncate text-[0.8rem] text-muted">{studio.baseUrl}</p>
                </div>
                <Btn
                  variante="plein"
                  disabled={busy}
                  onClick={() => useStudio(studio)}
                  className="min-h-9 px-3 py-1.5 text-[0.88rem]"
                >
                  {r.use}
                </Btn>
              </li>
            ))}
          </ul>
        </div>
      )}

      {discovery.studios.length === 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[0.84rem] text-muted" role="status">
          <span>{discovery.searching ? r.searching : ""}</span>
          {!discovery.searching && (
            <button
              type="button"
              onClick={startScan}
              className="cursor-pointer border-0 bg-transparent p-0 text-[0.84rem] font-semibold text-deep underline hover:text-deeper"
            >
              {r.searchAgain}
            </button>
          )}
        </div>
      )}

      <Field label={p.instance} help={p.instanceHelp}>
        <input
          value={instance}
          onChange={(e) => {
            edited.current = true;
            setInstance(e.target.value);
          }}
          placeholder="console.sadakhutbah.org"
          autoComplete="off"
          spellCheck={false}
          required
          className={inputClass}
        />
      </Field>

      {displays.length > 0 && (
        <Field label={str.projector.screen} help={r.screenHelp}>
          <select
            value={chosenDisplay?.id ?? ""}
            onFocus={refreshDisplays}
            onChange={(e) => setDisplayId(Number(e.target.value))}
            className={selectClass}
          >
            {displays.map((d) => (
              <option key={d.id} value={d.id}>
                {displayLabel(d)}
              </option>
            ))}
          </select>
        </Field>
      )}

      <p className="m-0 text-[0.82rem] text-muted">{r.exitHint}</p>

      {error && <ErrorBox>{error}</ErrorBox>}

      <div className="flex flex-wrap items-center gap-2.5">
        <Btn type="submit" disabled={busy}>
          {busy ? r.opening : r.submit}
        </Btn>
        {onCancel && (
          <Btn variante="ghost" disabled={busy} onClick={onCancel}>
            {r.cancel}
          </Btn>
        )}
      </div>
    </form>
  );
}
