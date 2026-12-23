/** Clean stops get this long, all together: beyond, the application quits without waiting for them. */
export const QUIT_STEPS_TIMEOUT_MS = 4_000;
/** Then the windows get this long to close (a frozen page never answers) before the process is ended. */
export const QUIT_CLOSE_TIMEOUT_MS = 3_000;

export interface QuitStep {
  name: string;
  run: () => unknown;
}

export interface QuitSequenceOptions {
  steps: QuitStep[];
  /** `app.quit`: closes the windows, then ends the process. */
  quit: () => void;
  /** `app.exit`: ends the process whatever the windows answer. */
  forceExit: () => void;
  log: (message: string) => void;
  stepsTimeoutMs?: number;
  closeTimeoutMs?: number;
}

/**
 * The `before-quit` listener: holds the quit while the steps run (each started once, in order, without waiting for the
 * previous one), then quits for good. Bounded: a step that never ends, or a window that never closes, cannot keep the
 * process alive. No Electron import, for the tests.
 */
export function createQuitSequence(o: QuitSequenceOptions): (event: { preventDefault(): void }) => void {
  let state: "idle" | "stopping" | "leaving" = "idle";

  const leave = () => {
    state = "leaving";
    setTimeout(() => {
      o.log("Quit: the windows did not close in time, ending the process.");
      o.forceExit();
    }, o.closeTimeoutMs ?? QUIT_CLOSE_TIMEOUT_MS);
    o.quit();
  };

  const stopAll = () => {
    const pending = new Set<string>();
    let left = false;
    const finish = () => {
      if (left) return;
      left = true;
      clearTimeout(deadline);
      // A task of its own, never a microtask. When the system asks to quit (signal, menu, Dock), Electron drains the
      // microtasks before `before-quit` returns: a quit called there runs inside the one being prevented, which then
      // cancels it. The windows close, nothing ends the process, and it stays alive without a window.
      setImmediate(leave);
    };
    const deadline = setTimeout(() => {
      o.log(`Quit: not stopped in time: ${[...pending].join(", ")}.`);
      finish();
    }, o.stepsTimeoutMs ?? QUIT_STEPS_TIMEOUT_MS);

    const runs = o.steps.map(async ({ name, run }) => {
      pending.add(name);
      try {
        await run();
      } catch (e) {
        o.log(`Quit: ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      pending.delete(name);
    });
    void Promise.all(runs).then(finish);
  };

  return (event) => {
    if (state === "leaving") return;
    event.preventDefault();
    if (state === "stopping") return;
    state = "stopping";
    stopAll();
  };
}
