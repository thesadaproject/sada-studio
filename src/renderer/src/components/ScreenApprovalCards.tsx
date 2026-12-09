import { useEffect, useReducer } from "react";
import { initialScreenApprovalState, screenApprovalReducer, type ScreenApprovalAction } from "@core/discovery/screen-card";
import type { IpcResult } from "@shared/ipc";
import { fill, str } from "../strings";

export function ScreenApprovalCards() {
  const [state, dispatch] = useReducer(screenApprovalReducer, initialScreenApprovalState);

  useEffect(() => {
    let active = true;
    const unsubscribe = window.studio.screenApproval.onPending((pending) => dispatch({ type: "sync", pending }));
    void window.studio.screenApproval.get().then((result) => {
      if (active && result.ok) dispatch({ type: "sync", pending: result.value });
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const timers = state.notices.map((notice) =>
      window.setTimeout(() => dispatch({ type: "notice-dismissed", id: notice.id }), 5_000),
    );
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [state.notices]);

  const act = async (id: string, action: ScreenApprovalAction) => {
    dispatch({ type: "action-started", id, action });
    let result: IpcResult<null>;
    try {
      result = action === "approve" ? await window.studio.screenApproval.approve(id) : await window.studio.screenApproval.reject(id);
    } catch (error) {
      dispatch({
        type: "action-failed",
        id,
        status: 0,
        message: error instanceof Error ? error.message : String(error),
        dismissedMessage: str.screenApproval.unavailable,
      });
      return;
    }
    if (result.ok) {
      dispatch({ type: "action-succeeded", id });
    } else {
      dispatch({
        type: "action-failed",
        id,
        status: result.status,
        message: result.message,
        dismissedMessage: str.screenApproval.unavailable,
      });
    }
  };

  if (!state.pending.length && !state.notices.length) return null;

  return (
    <div className="mx-auto grid w-full max-w-[1180px] gap-2 px-6 pt-4" aria-live="polite">
      {state.pending.map((screen) => {
        const busy = state.busy[screen.id];
        return (
          <section key={screen.id} className="rounded-[10px] border border-[#d8c99f] bg-[#fffaf0] px-4 py-3 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="m-0 font-semibold text-deeper">
                  {fill(str.screenApproval.nearby, { name: screen.name || str.screenApproval.fallbackName })}
                </p>
                <p className="m-0 mt-1 text-[0.9rem] text-muted">{fill(str.screenApproval.code, { code: screen.userCode })}</p>
                {state.errors[screen.id] && (
                  <p role="alert" className="m-0 mt-1 text-[0.85rem] text-[#7a1f20]">
                    {state.errors[screen.id]}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void act(screen.id, "approve")}
                  className="min-h-10 rounded-[8px] border border-deep bg-deep px-4 py-2 font-semibold text-white hover:bg-deeper disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy === "approve" ? str.screenApproval.approving : str.screenApproval.approve}
                </button>
                <button
                  type="button"
                  disabled={Boolean(busy)}
                  onClick={() => void act(screen.id, "reject")}
                  className="min-h-10 rounded-[8px] border border-line bg-white px-4 py-2 font-semibold text-deep hover:bg-paper-2 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {busy === "reject" ? str.screenApproval.rejecting : str.screenApproval.reject}
                </button>
              </div>
            </div>
          </section>
        );
      })}
      {state.notices.map((notice, index) => (
        <p key={`${notice.id}-${index}`} role="status" className="m-0 rounded-lg bg-paper-2 px-3 py-2 text-[0.85rem] text-muted">
          {notice.message}
        </p>
      ))}
    </div>
  );
}
