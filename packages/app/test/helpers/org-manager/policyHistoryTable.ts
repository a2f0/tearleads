import { act, fireEvent, within } from "@testing-library/react";
import { getPolicyVersionLabel } from "../../../src/mini-apps/org-manager/policy-history/policyHistoryLabels";

const VERSION_CELL_INDEX = 2;

function readVersion(row: Element): number {
  return Number(row.querySelectorAll("td")[VERSION_CELL_INDEX]?.textContent);
}

function listRows(scope: HTMLElement): HTMLElement[] {
  return Array.from(
    scope.querySelectorAll<HTMLElement>(".org-manager-policy-history-row"),
  );
}

/** The versions the policy history lists, from the top. */
export function listPolicyVersions(scope: HTMLElement): number[] {
  return listRows(scope).map(readVersion);
}

export function getPolicyVersionRow(
  scope: HTMLElement,
  version: number,
): HTMLElement {
  const row = listRows(scope).find((item) => readVersion(item) === version);
  if (!row) {
    throw new Error(
      `Expected version ${version} among [${listPolicyVersions(scope)}].`,
    );
  }
  return row;
}

/** The detail a version's row opens in the list's place. */
export function getPolicyVersionDetail(
  scope: HTMLElement,
  version: number,
): HTMLElement {
  return within(scope).getByRole("region", {
    name: getPolicyVersionLabel(version),
  });
}

/** Opens a version from its row in the list. */
export function openPolicyVersion(
  scope: HTMLElement,
  version: number,
): HTMLElement {
  fireEvent.click(getPolicyVersionRow(scope, version));
  return getPolicyVersionDetail(scope, version);
}

/** A version's values under `label`, in order. */
export function getPolicyVersionValues(
  detail: HTMLElement,
  label: string,
): string[] {
  return within(detail)
    .queryAllByText(label, { selector: "dt" })
    .map((term) => term.nextElementSibling?.textContent ?? "");
}

/** Switches an open Org Manager to Organization → Policy history. */
export async function openOrganizationPolicyHistoryTab(
  scope: HTMLElement,
): Promise<void> {
  const orgButton = within(scope).getAllByRole("button", {
    name: "Organization",
  })[0];
  if (!orgButton) {
    throw new Error("Expected Organization section button.");
  }
  await act(async () => {
    fireEvent.click(orgButton);
  });
  const tab = await within(scope).findByRole("tab", { name: "Policy history" });
  await act(async () => {
    fireEvent.click(tab);
  });
}

/** Opens a version from its row, runs `inspect`, and returns to the list. */
export async function inspectPolicyVersionDetail(
  scope: HTMLElement,
  version: number,
  inspect: (detail: HTMLElement) => void,
): Promise<void> {
  const row = getPolicyVersionRow(scope, version);
  await act(async () => {
    fireEvent.click(row);
  });
  inspect(getPolicyVersionDetail(scope, version));
  await act(async () => {
    fireEvent.click(within(scope).getByRole("tab", { name: "Policy history" }));
  });
}
