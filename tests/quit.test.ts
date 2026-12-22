import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuitSequence, type QuitStep } from "../src/main/quit";

/**
 * Electron's `Browser::Quit` as seen when the system asks to quit: the microtasks run before the `before-quit` emission
 * returns, and the outcome of that emission overwrites whatever a nested quit decided. Windows close later.
 */
class FakeApp {
  quitting = false;
  exited = false;
  forced = false;
  windowsAnswer = true;
  windows = 1;
  listener: (e: { preventDefault(): void }) => void = () => undefined;

  /** `await` between the listener and the outcome: the microtasks are drained inside the emission. */
  async systemQuit(): Promise<void> {
    let prevented = false;
    this.listener({ preventDefault: () => (prevented = true) });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    this.outcome(prevented);
  }

  quit(): void {
    if (this.quitting) return;
    let prevented = false;
    this.listener({ preventDefault: () => (prevented = true) });
    this.outcome(prevented);
  }

  exit(): void {
    this.forced = true;
    this.exited = true;
  }

  private outcome(prevented: boolean): void {
    this.quitting = !prevented;
    if (prevented || !this.windowsAnswer) return;
    setTimeout(() => {
      this.windows = 0;
      if (this.quitting) this.exited = true;
    }, 5);
  }
}

function setup(steps: QuitStep[]) {
  const app = new FakeApp();
  const log = vi.fn();
  app.listener = createQuitSequence({ steps, quit: () => app.quit(), forceExit: () => app.exit(), log, stepsTimeoutMs: 1_000, closeTimeoutMs: 500 });
  return { app, log };
}

describe("quit sequence", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("the fake reproduces the hang: a quit from a microtask is cancelled by the one being prevented", async () => {
    const app = new FakeApp();
    let done = false;
    app.listener = (e) => {
      if (done) return;
      e.preventDefault();
      void Promise.resolve().then(() => {
        done = true;
        app.quit();
      });
    };
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(app).toMatchObject({ windows: 0, exited: false });
  });

  it("ends the process when every step is done at once", async () => {
    const { app } = setup([{ name: "nothing to stop", run: async () => undefined }]);
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(10);
    expect(app).toMatchObject({ exited: true, forced: false });
  });

  it("waits for a slow step before quitting", async () => {
    let stopped = false;
    const { app, log } = setup([{ name: "slow", run: () => new Promise<void>((r) => setTimeout(() => ((stopped = true), r()), 600)) }]);
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(590);
    expect(app).toMatchObject({ exited: false, windows: 1 });
    await vi.advanceTimersByTimeAsync(30);
    expect(stopped).toBe(true);
    expect(app).toMatchObject({ exited: true, forced: false });
    expect(log).not.toHaveBeenCalled();
  });

  it("quits without a step that never ends, and names it in the log", async () => {
    const { app, log } = setup([
      { name: "network discovery", run: () => new Promise(() => undefined) },
      { name: "sources", run: () => undefined },
    ]);
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(1_010);
    expect(app).toMatchObject({ exited: true, forced: false });
    expect(log).toHaveBeenCalledExactlyOnceWith("Quit: not stopped in time: network discovery.");
  });

  it("runs the other steps when one throws or rejects", async () => {
    const last = vi.fn();
    const { app, log } = setup([
      { name: "a", run: () => { throw new Error("boom"); } },
      { name: "b", run: () => Promise.reject(new Error("late boom")) },
      { name: "c", run: last },
    ]);
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(10);
    expect(last).toHaveBeenCalledOnce();
    expect(log.mock.calls.flat()).toEqual(["Quit: a: boom", "Quit: b: late boom"]);
    expect(app.exited).toBe(true);
  });

  it("starts the steps once when asked to quit again meanwhile", async () => {
    const run = vi.fn(() => new Promise<void>((r) => setTimeout(r, 100)));
    const { app } = setup([{ name: "slow", run }]);
    await app.systemQuit();
    await app.systemQuit();
    app.quit();
    expect(app.quitting).toBe(false);
    await vi.advanceTimersByTimeAsync(110);
    expect(run).toHaveBeenCalledOnce();
    expect(app.exited).toBe(true);
  });

  it("ends the process when the windows never close", async () => {
    const { app } = setup([]);
    app.windowsAnswer = false;
    await app.systemQuit();
    await vi.advanceTimersByTimeAsync(490);
    expect(app.exited).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(app).toMatchObject({ exited: true, forced: true });
  });
});
