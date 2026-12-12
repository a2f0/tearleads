import type { DocumentAttachment } from "@tearleads/client-sdk";

export interface AvatarSource {
  blob: Blob;
  photo?: DocumentAttachment | undefined;
}

export type AvatarPickerState =
  | { status: "idle" }
  | {
      status: "loading";
      request: number;
    }
  | { status: "editing"; source: AvatarSource }
  | { status: "failed"; message: string }
  // The current avatar is open in the image viewer. It shares this machine
  // with the crop editor so the two overlays are never open together.
  | { status: "viewing" };

type AvatarPickerEvent =
  | { type: "load"; request: number }
  | {
      type: "loaded";
      request: number;
      source: AvatarSource | null;
    }
  | { type: "failed"; request: number; message: string }
  | { type: "pick"; source: AvatarSource }
  | { type: "view" }
  | { type: "avatar-removed" }
  | { type: "close" };

export function transitionAvatarPicker(
  state: AvatarPickerState,
  event: AvatarPickerEvent,
): AvatarPickerState {
  switch (event.type) {
    case "load":
      return {
        status: "loading",
        request: event.request,
      };
    case "loaded":
      if (state.status !== "loading" || event.request !== state.request)
        return state;
      return event.source
        ? { status: "editing", source: event.source }
        : { status: "idle" };
    case "failed":
      return state.status === "loading" && event.request === state.request
        ? { status: "failed", message: event.message }
        : state;
    case "pick":
      return { status: "editing", source: event.source };
    // A photo on its way to the crop editor, or the editor itself, keeps the
    // viewer shut; a failure message gives way to it.
    case "view":
      return state.status === "idle" || state.status === "failed"
        ? { status: "viewing" }
        : state;
    // Only the viewer closes when the avatar goes: an editor open for a first
    // avatar has none yet.
    case "avatar-removed":
      return state.status === "viewing" ? { status: "idle" } : state;
    case "close":
      return { status: "idle" };
  }
}
