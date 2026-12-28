import { useWindowBackActionValue } from "@tearleads/windowing";
import type { ReactNode } from "react";
import { DocumentRowPlace } from "../../src/document-types/shared/DocumentRowPlace";
import { WithWindowToolbar } from "./windowToolbarProbe";

/** Back, where whatever is open has registered one. */
export function HostBack() {
  const back = useWindowBackActionValue();
  return back ? (
    <button type="button" onClick={back.onClick}>
      {back.label}
    </button>
  ) : null;
}

/** A document's host: its toolbar, its Back, and a place to open a row in. */
export function DocumentRowHost({ children }: { children: ReactNode }) {
  return (
    <WithWindowToolbar>
      <HostBack />
      <div>
        <DocumentRowPlace>{children}</DocumentRowPlace>
      </div>
    </WithWindowToolbar>
  );
}
