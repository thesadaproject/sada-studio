import type { PendingScreen } from "../api/types";

export type ScreenApprovalAction = "approve" | "reject";

export interface ScreenApprovalState {
  pending: PendingScreen[];
  busy: Record<string, ScreenApprovalAction>;
  errors: Record<string, string>;
  hiddenIds: string[];
  notices: Array<{ id: string; message: string }>;
}

export type ScreenApprovalEvent =
  | { type: "sync"; pending: PendingScreen[] }
  | { type: "action-started"; id: string; action: ScreenApprovalAction }
  | { type: "action-succeeded"; id: string }
  | { type: "action-failed"; id: string; status: number; message: string; dismissedMessage: string }
  | { type: "notice-dismissed"; id: string };

export const initialScreenApprovalState: ScreenApprovalState = {
  pending: [],
  busy: {},
  errors: {},
  hiddenIds: [],
  notices: [],
};

const isTerminalActionError = (status: number) => status === 404 || status === 409 || status === 410;

/** Keeps action feedback local to its card and ignores poll responses that race with a completed action. */
export function screenApprovalReducer(state: ScreenApprovalState, event: ScreenApprovalEvent): ScreenApprovalState {
  switch (event.type) {
    case "sync": {
      const incomingIds = new Set(event.pending.map((screen) => screen.id));
      const hiddenIds = state.hiddenIds.filter((id) => incomingIds.has(id));
      const hidden = new Set(hiddenIds);
      const pending = event.pending.filter((screen) => !hidden.has(screen.id));
      const pendingIds = new Set(pending.map((screen) => screen.id));
      return {
        ...state,
        pending,
        hiddenIds,
        busy: Object.fromEntries(Object.entries(state.busy).filter(([id]) => pendingIds.has(id))),
        errors: Object.fromEntries(Object.entries(state.errors).filter(([id]) => pendingIds.has(id))),
      };
    }
    case "action-started":
      return {
        ...state,
        busy: { ...state.busy, [event.id]: event.action },
        errors: Object.fromEntries(Object.entries(state.errors).filter(([id]) => id !== event.id)),
      };
    case "action-succeeded":
      return {
        ...state,
        pending: state.pending.filter((screen) => screen.id !== event.id),
        busy: Object.fromEntries(Object.entries(state.busy).filter(([id]) => id !== event.id)),
        errors: Object.fromEntries(Object.entries(state.errors).filter(([id]) => id !== event.id)),
        hiddenIds: state.hiddenIds.includes(event.id) ? state.hiddenIds : [...state.hiddenIds, event.id],
      };
    case "action-failed":
      if (isTerminalActionError(event.status)) {
        return {
          ...state,
          pending: state.pending.filter((screen) => screen.id !== event.id),
          busy: Object.fromEntries(Object.entries(state.busy).filter(([id]) => id !== event.id)),
          errors: Object.fromEntries(Object.entries(state.errors).filter(([id]) => id !== event.id)),
          hiddenIds: state.hiddenIds.includes(event.id) ? state.hiddenIds : [...state.hiddenIds, event.id],
          notices: [...state.notices, { id: event.id, message: event.dismissedMessage }],
        };
      }
      return {
        ...state,
        busy: Object.fromEntries(Object.entries(state.busy).filter(([id]) => id !== event.id)),
        errors: { ...state.errors, [event.id]: event.message },
      };
    case "notice-dismissed":
      return { ...state, notices: state.notices.filter((notice) => notice.id !== event.id) };
  }
}
