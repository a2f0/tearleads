import { expect, mock, test } from "bun:test";
import { createDomainScope, type DocumentSummary } from "@tearleads/client-sdk";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import {
  personContact,
  personFolder,
  personFolderProps,
} from "../../../test/helpers/explorer/containerDocuments";
import {
  ContainerDocumentViewHost,
  replaceContactView,
} from "../../../test/helpers/explorer/containerDocumentViewHost";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";

const restores = undoAfterEach();

const UNAVAILABLE =
  "Primary document is unavailable on this device. Showing contents.";

function EditablePrimary() {
  const [value, setValue] = useState("saved");
  return (
    <input
      aria-label="Primary draft"
      value={value}
      onChange={(e) => setValue(e.target.value)}
    />
  );
}

/** A folder whose primary document has loaded, and whose next load waits. */
function renderFolder(primary: DocumentSummary | null) {
  const shown = personFolderProps();
  const load = mock(async () => primary);
  shown.documentQueries.loadContainerDocumentSummary = load;
  const folder = (changes: Partial<typeof shown> = {}) => (
    <ContainerDocumentViewHost
      {...shown}
      onOpenDocument={() => {}}
      {...changes}
    >
      Contents
    </ContainerDocumentViewHost>
  );
  const view = render(folder());
  return {
    load,
    /** Shows the folder again, and returns what its load waits for. */
    reload: (changes: Partial<typeof shown>) => {
      const pending = Promise.withResolvers<DocumentSummary | null>();
      load.mockImplementation(() => pending.promise);
      view.rerender(folder(changes));
      return pending;
    },
    view,
  };
}

test("same-primary refresh preserves draft and focus, but an unavailable result removes it", async () => {
  replaceContactView(restores, EditablePrimary);
  const { load, reload, view } = renderFolder(personContact);
  await waitFor(() => expect(view.queryByRole("textbox") !== null).toBe(true));
  const input = view.getByRole("textbox") as HTMLInputElement;
  input.focus();
  fireEvent.change(input, { target: { value: "unsaved" } });
  const refresh = reload({ revision: 1 });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  expect(view.queryByRole("textbox") === input).toBe(true);
  expect(input.value).toBe("unsaved");
  expect(document.activeElement === input).toBe(true);
  await act(async () =>
    refresh.resolve({ ...personContact, title: "Refreshed" }),
  );
  expect(view.queryByRole("textbox") === input).toBe(true);
  expect(input.value).toBe("unsaved");
  reload({ revision: 2 }).resolve(null);
  await waitFor(() => expect(view.queryByRole("textbox") === null).toBe(true));
  expect(view.getByText("Contents")).toBeTruthy();
});

test.each([
  ["primary", { node: { ...personFolder, primaryDocumentId: "other" } }],
  ["account", { scope: createDomainScope() }],
  ["container", { node: { ...personFolder, id: "other" } }],
  ["access", { node: { ...personFolder, effectiveAccessLevel: "read" } }],
  ["failed", {}],
] as const)(
  "%s change does not retain a loaded primary",
  async (reason, changes) => {
    replaceContactView(restores, EditablePrimary);
    const { reload, view } = renderFolder(personContact);
    await waitFor(() =>
      expect(view.queryByRole("textbox") !== null).toBe(true),
    );
    const pending = reload({ revision: 1, ...changes });
    if (reason !== "failed")
      expect(view.queryByRole("textbox") === null).toBe(true);
    await act(async () => pending.reject(new Error("Lookup refused")));
    expect(view.queryByRole("textbox") === null).toBe(true);
    expect(view.getByText("Lookup refused")).toBeTruthy();
  },
);

test("unavailable primary notice stays visible across sync revision refreshes", async () => {
  const { load, reload, view } = renderFolder(null);
  expect(view.queryByText(UNAVAILABLE)).toBeNull();
  await waitFor(() => expect(view.queryByText(UNAVAILABLE)).not.toBeNull());

  const pending = reload({ revision: 1 });
  await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

  // Notice stays mounted while the refresh is in flight rather than blinking out.
  expect(view.queryByText(UNAVAILABLE)).not.toBeNull();

  await act(async () => pending.resolve(null));
  expect(view.queryByText(UNAVAILABLE)).not.toBeNull();
});
