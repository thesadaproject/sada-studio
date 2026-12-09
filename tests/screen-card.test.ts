import { describe, expect, it } from "vitest";
import type { PendingScreen } from "../src/core/api/types";
import { initialScreenApprovalState, screenApprovalReducer } from "../src/core/discovery/screen-card";

const screen: PendingScreen = { id: "42", userCode: "ABCD-2345", name: "Écran salle des femmes", requestedAt: "2026-12-09T12:00:00Z" };

describe("screen approval card reducer", () => {
  it("keeps polling updates separate from the pending action button", () => {
    const started = screenApprovalReducer(initialScreenApprovalState, { type: "sync", pending: [screen] });
    const busy = screenApprovalReducer(started, { type: "action-started", id: screen.id, action: "approve" });
    const refreshed = screenApprovalReducer(busy, { type: "sync", pending: [{ ...screen, name: "Écran principal" }] });

    expect(refreshed.busy).toEqual({ [screen.id]: "approve" });
    expect(refreshed.pending[0]?.name).toBe("Écran principal");
  });

  it("does not restore a card from a stale poll after a successful action", () => {
    const visible = screenApprovalReducer(initialScreenApprovalState, { type: "sync", pending: [screen] });
    const accepted = screenApprovalReducer(visible, { type: "action-succeeded", id: screen.id });
    const stale = screenApprovalReducer(accepted, { type: "sync", pending: [screen] });

    expect(stale.pending).toEqual([]);
    expect(stale.hiddenIds).toEqual([screen.id]);
  });

  it.each([404, 409, 410])("dismisses a card after a terminal %s response with a short notice", (status) => {
    const visible = screenApprovalReducer(initialScreenApprovalState, { type: "sync", pending: [screen] });
    const dismissed = screenApprovalReducer(visible, {
      type: "action-failed",
      id: screen.id,
      status,
      message: "server detail",
      dismissedMessage: "This request is no longer available.",
    });

    expect(dismissed.pending).toEqual([]);
    expect(dismissed.notices).toEqual([{ id: screen.id, message: "This request is no longer available." }]);
  });

  it("shows a non-terminal error without removing the card", () => {
    const visible = screenApprovalReducer(initialScreenApprovalState, { type: "sync", pending: [screen] });
    const busy = screenApprovalReducer(visible, { type: "action-started", id: screen.id, action: "reject" });
    const failed = screenApprovalReducer(busy, {
      type: "action-failed",
      id: screen.id,
      status: 0,
      message: "Network unavailable",
      dismissedMessage: "Not available",
    });

    expect(failed.pending).toEqual([screen]);
    expect(failed.busy).toEqual({});
    expect(failed.errors[screen.id]).toBe("Network unavailable");
  });
});
