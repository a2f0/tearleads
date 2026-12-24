import { within } from "@testing-library/react";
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

/** The dialog a version's row opens. */
export function getPolicyVersionDialog(
  scope: HTMLElement,
  version: number,
): HTMLElement {
  return within(scope).getByRole("dialog", {
    name: getPolicyVersionLabel(version),
  });
}
