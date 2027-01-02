import { afterEach, expect, test } from "bun:test";
import {
  type InsurancePolicyDocumentFields,
  readInsurancePolicyFieldValues,
} from "@tearleads/app-domain/document-types/insurance-policy/insurancePolicyDocumentDefinition";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  createDocumentInExplorer,
  findEnabledTextbox,
  getReadRowText,
} from "../../../test/helpers/pane/documentRestart";
import {
  cleanupPaneTestEnvironment,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/pane/paneTestUtils";
import { InsurancePolicyFields } from "./InsurancePolicyApp";

afterEach(async () => {
  cleanup();
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

function renderFields(
  source: Record<string, string>,
  overrides: Partial<Parameters<typeof InsurancePolicyFields>[0]> = {},
) {
  return render(
    <InsurancePolicyFields
      disabled={false}
      fields={readInsurancePolicyFieldValues(source)}
      isEditing
      onChange={() => undefined}
      ready
      {...overrides}
    />,
  );
}

test("choosing a policy type patches it and the type names the insured", () => {
  const patches: Array<Partial<InsurancePolicyDocumentFields>> = [];
  const view = renderFields(
    { policyType: "auto" },
    { onChange: (patch) => patches.push(patch) },
  );
  expect(view.getByLabelText("Insured Vehicle")).toBeTruthy();
  expect(view.queryByLabelText("Member ID")).toBeNull();
  expect(view.getByLabelText("Expiration Date").getAttribute("type")).toBe(
    "date",
  );

  fireEvent.click(view.getByRole("combobox", { name: "Policy type" }));
  const health = within(document.body)
    .getByText("Health")
    .closest('[role="option"]');
  if (!(health instanceof HTMLElement)) {
    throw new Error("Expected the Health option.");
  }
  fireEvent.click(health);
  fireEvent.change(view.getByLabelText("Insurer"), {
    target: { value: "Acme" },
  });
  expect(patches).toEqual([{ policyType: "health" }, { insurer: "Acme" }]);
});

test("a health policy offers member and prescription fields", () => {
  const view = renderFields({ policyType: "health" });
  for (const label of ["Member ID", "Group Number", "Rx BIN", "Rx PCN"]) {
    expect(view.getByLabelText(label)).toBeTruthy();
  }
  expect(view.getByLabelText("Covered Members")).toBeTruthy();
});

test("clearing a recorded variant field keeps its input until the edit ends", () => {
  const read = (source: Record<string, string>) =>
    readInsurancePolicyFieldValues(source);
  const props = {
    disabled: false,
    onChange: () => undefined,
    ready: true,
  };
  // Member ID belongs to health plans; this auto policy shows it only because
  // it holds a value.
  const view = render(
    <InsurancePolicyFields
      {...props}
      fields={read({ memberId: "M-1", policyType: "auto" })}
      isEditing
    />,
  );
  expect(view.getByLabelText("Member ID")).toBeTruthy();
  view.rerender(
    <InsurancePolicyFields
      {...props}
      fields={read({ memberId: "", policyType: "auto" })}
      isEditing
    />,
  );
  expect(view.getByLabelText("Member ID")).toBeTruthy();

  // Done ends the edit; the cleared field then hides, and a new edit starts
  // from the fields as they stand.
  view.rerender(
    <InsurancePolicyFields
      {...props}
      fields={read({ memberId: "", policyType: "auto" })}
      isEditing={false}
    />,
  );
  expect(view.queryByText("Member ID")).toBeNull();
  view.rerender(
    <InsurancePolicyFields
      {...props}
      fields={read({ memberId: "", policyType: "auto" })}
      isEditing
    />,
  );
  expect(view.queryByLabelText("Member ID")).toBeNull();
});

test("read mode shows the type's label and skips other variants' empty fields", () => {
  const view = renderFields(
    { insurer: "Acme Mutual", policyType: "home" },
    { isEditing: false },
  );
  expect(view.getByText("Home")).toBeTruthy();
  expect(view.queryByText("home")).toBeNull();
  expect(view.getByText("Acme Mutual")).toBeTruthy();
  expect(view.getByText("Insured Property")).toBeTruthy();
  expect(view.queryByText("Rx BIN")).toBeNull();
  expect(view.queryByRole("region", { name: "Member & Pharmacy" })).toBeNull();
  expect(view.queryByRole("combobox")).toBeNull();
});

test("health policy groups member and pharmacy fields into their own section", () => {
  const view = renderFields(
    { insurer: "Acme Mutual", policyType: "health", rxBin: "610014" },
    { isEditing: false },
  );
  expect(view.getByRole("region", { name: "Policy" })).toBeTruthy();
  expect(view.getByRole("region", { name: "Member & Pharmacy" })).toBeTruthy();
  expect(view.getByRole("region", { name: "Coverage & Contact" })).toBeTruthy();
});

test(
  "Explorer records a health card with a PDF policy and reads it back after a restart",
  async () => {
    const { panel, reopen } = await createDocumentInExplorer(
      "Insurance Policy",
      "insurance-policy-reopen",
    );

    const insurer = await findEnabledTextbox(panel, "Insurer");
    fireEvent.change(insurer, { target: { value: "Acme Mutual" } });
    fireEvent.click(panel.getByRole("combobox", { name: "Policy type" }));
    fireEvent.click(
      within(document.body).getByRole("option", { name: "Health" }),
    );
    const rxBin = await panel.findByRole<HTMLInputElement>("textbox", {
      name: "Rx BIN",
    });
    fireEvent.change(rxBin, { target: { value: "610014" } });
    await waitFor(() => expect(rxBin.value).toBe("610014"));
    fireEvent.change(panel.getByLabelText("Policy Documents"), {
      target: {
        files: [
          new File(["%PDF-1.7"], "policy.pdf", { type: "application/pdf" }),
        ],
      },
    });
    await panel.findByText("policy.pdf");
    fireEvent.click(panel.getByRole("button", { name: "Done" }));
    expect(await panel.findByText("PDF document")).toBeTruthy();
    const restored = await reopen("Acme Mutual Health Insurance");
    await waitFor(() => {
      expect(getReadRowText(restored, "Rx BIN")).toContain("610014");
      expect(restored.getByText("policy.pdf")).toBeTruthy();
    });
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
