import { useEffect, useRef } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";

/**
 * Calls `onChange` when the access to a folder may have changed, on this device
 * or another. The engine marks `org-manager` for each folder that the server
 * reports as changed, in any organization, and for each update of the active
 * one. Typing in a document marks nothing here.
 */
export function useContainerAccessChanges(onChange: () => void): void {
  const engineClient = useIdentityEngineClient();
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  useEffect(
    () => engineClient?.subscribe("org-manager", () => onChangeRef.current()),
    [engineClient],
  );
}
