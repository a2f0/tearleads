import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { ORG_MANAGER_LABELS } from "./labels";
import { OrgManagerMenu } from "./OrgManagerMenu";
import type { OrgManagerView } from "./routes";

afterEach(() => cleanup());

test("org manager menu lists every section, organization first", () => {
  const view = render(<OrgManagerMenu setView={() => undefined} />);

  expect(
    view.getAllByRole("button").map((button) => button.textContent),
  ).toEqual([
    ORG_MANAGER_LABELS.organization,
    ORG_MANAGER_LABELS.directory,
    ORG_MANAGER_LABELS.groups,
    ORG_MANAGER_LABELS.grants,
    ORG_MANAGER_LABELS.usage,
    ORG_MANAGER_LABELS.billing,
  ]);
});

test("org manager menu drills into the tapped section", () => {
  const navigated: OrgManagerView[] = [];
  const view = render(
    <OrgManagerMenu setView={(next) => navigated.push(next)} />,
  );

  fireEvent.click(view.getByText(ORG_MANAGER_LABELS.grants));
  fireEvent.click(view.getByText(ORG_MANAGER_LABELS.billing));

  expect(navigated).toEqual(["grants", "billing"]);
});
