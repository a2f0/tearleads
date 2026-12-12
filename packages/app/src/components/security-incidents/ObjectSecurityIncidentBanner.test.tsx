import { afterEach, expect, mock, test } from "bun:test";
import type { SecurityIncident } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  ObjectSecurityIncidentBannerView,
  selectObjectSecurityIncidents,
} from "./ObjectSecurityIncidentBanner";

afterEach(() => {
  cleanup();
});

function incident(
  overrides: Pick<SecurityIncident, "code" | "objectId" | "objectKind">,
): SecurityIncident {
  return {
    detectedAt: "2026-12-01T10:00:00.000Z",
    evidenceHashes: {},
    id: `${overrides.code}-${overrides.objectId}`,
    lastDetectedAt: "2026-12-01T10:00:00.000Z",
    occurrenceCount: 1,
    operation: "document.sync",
    organizationId: null,
    trustDomain: null,
    ...overrides,
  };
}

const tampered = incident({
  code: "invalid_shape",
  objectId: "note-1",
  objectKind: "document",
});
const rolledBack = incident({
  code: "rollback",
  objectId: "note-1",
  objectKind: "document",
});
const folder = incident({
  code: "hash_mismatch",
  objectId: "note-1",
  objectKind: "container",
});

test("an item's banner reads only the incidents that name that item", () => {
  const ledger = {
    incidents: [tampered, folder, rolledBack],
    requestId: 1,
    status: "ready",
  } as const;
  expect(selectObjectSecurityIncidents(ledger, "document", ["note-1"])).toEqual(
    [tampered, rolledBack],
  );
  // A document recorded under its local id before the server assigned one.
  expect(
    selectObjectSecurityIncidents(ledger, "document", ["server-id", "note-1"]),
  ).toEqual([tampered, rolledBack]);
  expect(selectObjectSecurityIncidents(ledger, "document", ["note-2"])).toEqual(
    [],
  );
  expect(
    selectObjectSecurityIncidents(
      { requestId: 1, status: "loading" },
      "document",
      ["note-1"],
    ),
  ).toEqual([]);
});

test("the banner leads with the most urgent incident and counts the rest", () => {
  const onOpenSecurity = mock(() => undefined);
  const view = render(
    <ObjectSecurityIncidentBannerView
      incidents={[tampered, rolledBack]}
      objectKind="document"
      onOpenSecurity={onOpenSecurity}
    />,
  );

  const banner = view.getByRole("alert");
  expect(banner.textContent).toContain(
    "Security incident on this item: Rollback",
  );
  expect(banner.textContent).toContain("1 more incident names this item.");
  fireEvent.click(view.getByRole("button", { name: "Open Security" }));
  expect(onOpenSecurity).toHaveBeenCalledTimes(1);
});

test("an item no incident names shows no banner", () => {
  const view = render(
    <ObjectSecurityIncidentBannerView
      incidents={[]}
      objectKind="container"
      onOpenSecurity={() => undefined}
    />,
  );
  expect(view.container.childElementCount).toBe(0);
});
