import "../../../../test/helpers/msw/server";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { RootAuditEvent } from "@tearleads/client-sdk";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identity/identityManagerTestRuntime";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  clickRootToolbarButton,
  renderRootWithSession,
} from "../../../../test/helpers/root/renderRootConsole";
import * as OperatorNames from "./useOperatorNames";

const OPERATOR_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "11111111-1111-4111-8111-111111111111";
const OPERATOR_ORGANIZATION_ID = "55555555-5555-4555-8555-555555555555";

afterEach(async () => {
  // Spies installed before a failed setup still come off.
  mock.restore();
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function auditEvent(
  overrides: Pick<RootAuditEvent, "action" | "id" | "targetUserId">,
): RootAuditEvent {
  return {
    actorSigningKeyFingerprint: "ab".repeat(32),
    actorUserId: OPERATOR_ID,
    filter: null,
    occurredAt: "2026-10-22T00:00:00.000Z",
    sourceIpAddress: "198.51.100.4",
    targetOrganizationId: null,
    ...overrides,
  };
}

test("an action newer than the console shows its operation id", async () => {
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const events = spyOn(tearleads.root, "listAuditEvents").mockResolvedValue({
    ok: true,
    data: {
      events: [
        auditEvent({
          action: "root.identities.futureAction.put",
          id: "33333333-3333-4333-8333-333333333333",
          targetUserId: MEMBER_ID,
        }),
        auditEvent({
          action: "root.reports.opsHealth.get",
          id: "44444444-4444-4444-8444-444444444444",
          targetUserId: null,
        }),
      ],
      nextCursor: null,
      operatorOrganizationId: null,
    },
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Audit" }));
    const table = await view.findByRole("table", { name: "Audit events" });
    expect(
      await within(table).findByText("root.identities.futureAction.put"),
    ).toBeTruthy();
    expect(
      within(table).getByText("Viewed operations health report"),
    ).toBeTruthy();
  } finally {
    events.mockRestore();
    restore();
  }
});

test("operators and the identities they acted on show their roster names beside their keys", async () => {
  const names = spyOn(OperatorNames, "useOperatorNames").mockReturnValue({
    names: new Map([
      [OPERATOR_ID, "Ada Lovelace"],
      [MEMBER_ID, "Grace Hopper"],
    ]),
    status: "named",
  });
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const events = spyOn(tearleads.root, "listAuditEvents").mockResolvedValue({
    ok: true,
    data: {
      events: [
        auditEvent({
          action: "root.access.grant",
          id: "33333333-3333-4333-8333-333333333333",
          targetUserId: MEMBER_ID,
        }),
      ],
      nextCursor: null,
      operatorOrganizationId: OPERATOR_ORGANIZATION_ID,
    },
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Audit" }));
    const table = await view.findByRole("table", { name: "Audit events" });
    expect(
      await within(table).findByRole("button", {
        name: "Ada Lovelace (abababababab...abababab)",
      }),
    ).toBeTruthy();
    expect(
      within(table).getByRole("button", {
        name: "Grace Hopper (11111111-111...11111111)",
      }),
    ).toBeTruthy();
    expect(names).toHaveBeenLastCalledWith(OPERATOR_ORGANIZATION_ID);

    // A refresh clears the rows but not the operator organization, so the
    // roster's names stay loaded rather than reloading.
    const before = names.mock.calls.length;
    await clickRootToolbarButton(view, "Refresh");
    await waitFor(() => expect(events).toHaveBeenCalledTimes(2));
    await within(table).findByRole("button", {
      name: "Ada Lovelace (abababababab...abababab)",
    });
    expect(names.mock.calls.slice(before)).not.toContainEqual([null]);
  } finally {
    events.mockRestore();
    names.mockRestore();
    restore();
  }
});

test("an operator roster this device cannot read leaves keys and says so", async () => {
  const names = spyOn(OperatorNames, "useOperatorNames").mockReturnValue({
    status: "failed",
  });
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const events = spyOn(tearleads.root, "listAuditEvents").mockResolvedValue({
    ok: true,
    data: {
      events: [
        auditEvent({
          action: "root.access.grant",
          id: "33333333-3333-4333-8333-333333333333",
          targetUserId: MEMBER_ID,
        }),
      ],
      nextCursor: null,
      operatorOrganizationId: OPERATOR_ORGANIZATION_ID,
    },
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Audit" }));
    expect(
      await view.findByText("Operator names could not be read on this device."),
    ).toBeTruthy();
    // The note does not wait for the events, so wait for the row as well.
    const table = view.getByRole("table", { name: "Audit events" });
    expect(
      await within(table).findByRole("button", {
        name: "abababababab...abababab",
      }),
    ).toBeTruthy();
  } finally {
    events.mockRestore();
    names.mockRestore();
    restore();
  }
});

test("signed in to another organization, the trail says where operator names come from", async () => {
  const { restore, tearleads, view } = await renderRootWithSession(true);
  const events = spyOn(tearleads.root, "listAuditEvents").mockResolvedValue({
    ok: true,
    data: {
      events: [
        auditEvent({
          action: "root.access.grant",
          id: "33333333-3333-4333-8333-333333333333",
          targetUserId: MEMBER_ID,
        }),
      ],
      nextCursor: null,
      operatorOrganizationId: OPERATOR_ORGANIZATION_ID,
    },
  });
  try {
    fireEvent.click(view.getByRole("button", { name: "Audit" }));
    expect(
      await view.findByText(/Switch to it in Org Manager to see their names/u),
    ).toBeTruthy();
    const table = view.getByRole("table", { name: "Audit events" });
    expect(
      within(table).getByRole("button", { name: /^Identity 11111111-111/u }),
    ).toBeTruthy();
  } finally {
    events.mockRestore();
    restore();
  }
});
