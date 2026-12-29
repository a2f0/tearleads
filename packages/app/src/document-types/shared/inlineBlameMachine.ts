import type { EngineClientCommandResult } from "@tearleads/client-sdk";

export type InlineBlameReport = Extract<
  EngineClientCommandResult,
  { readonly kind: "documentBlame" }
>["result"]["blame"];

export type InlineBlameState =
  | { readonly nextRequestId: number; readonly status: "off" }
  | {
      readonly nextRequestId: number;
      readonly report: InlineBlameReport | null;
      readonly requestId: number;
      readonly status: "loading";
    }
  | {
      readonly nextRequestId: number;
      readonly report: InlineBlameReport;
      readonly requestId: number;
      readonly status: "ready";
    }
  | {
      readonly message: string;
      readonly nextRequestId: number;
      readonly requestId: number;
      readonly status: "error";
    };

export type InlineBlameEvent =
  | { readonly type: "toggled" }
  | { readonly type: "closed" }
  | { readonly type: "document-changed" }
  | { readonly type: "version-changed" }
  | {
      readonly report: InlineBlameReport;
      readonly requestId: number;
      readonly type: "loaded";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly type: "failed";
    };

export const INITIAL_INLINE_BLAME_STATE: InlineBlameState = {
  nextRequestId: 1,
  status: "off",
};

function retainedReport(state: InlineBlameState): InlineBlameReport | null {
  return state.status === "ready" || state.status === "loading"
    ? state.report
    : null;
}

export function transitionInlineBlameState(
  state: InlineBlameState,
  event: InlineBlameEvent,
): InlineBlameState {
  switch (event.type) {
    case "toggled":
      if (state.status === "off") {
        return {
          nextRequestId: state.nextRequestId + 1,
          report: null,
          requestId: state.nextRequestId,
          status: "loading",
        };
      }
      return { nextRequestId: state.nextRequestId, status: "off" };
    case "closed":
    case "document-changed":
      return state.status === "off"
        ? state
        : { nextRequestId: state.nextRequestId, status: "off" };
    case "version-changed":
      if (state.status === "off") return state;
      return {
        nextRequestId: state.nextRequestId + 1,
        report: retainedReport(state),
        requestId: state.nextRequestId,
        status: "loading",
      };
    case "loaded":
      if (state.status !== "loading" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        nextRequestId: state.nextRequestId,
        report: event.report,
        requestId: state.requestId,
        status: "ready",
      };
    case "failed":
      if (state.status !== "loading" || state.requestId !== event.requestId) {
        return state;
      }
      return {
        message: event.message,
        nextRequestId: state.nextRequestId,
        requestId: state.requestId,
        status: "error",
      };
  }
}
