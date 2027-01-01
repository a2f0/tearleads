import { afterEach, expect, test } from "bun:test";
import { WindowMenuProvider } from "@tearleads/windowing";
import { cleanup, render } from "@testing-library/react";
import { CONTACTS_LABELS } from "../labels";
import { ContactsImportContactPanel } from "./ContactsImportContactPanel";

afterEach(cleanup);

function panel(importing: boolean) {
  return (
    <WindowMenuProvider>
      <ContactsImportContactPanel
        canImport={!importing}
        draftUserId="peer-link"
        importDraftContact={async () => undefined}
        importing={importing}
        isAuthenticated
        setDraftUserId={() => undefined}
      />
    </WindowMenuProvider>
  );
}

test("says that it is verifying, and keeps the link, while the import runs", () => {
  const view = render(panel(false));
  const link = view.getByRole("textbox", {
    name: CONTACTS_LABELS.contactUserIdField,
  }) as HTMLInputElement;
  expect(view.queryByRole("status")).toBeNull();
  expect(link.disabled).toBe(false);

  view.rerender(panel(true));
  expect(view.getByRole("status").textContent).toBe(
    CONTACTS_LABELS.importContactBusy,
  );
  expect(link.disabled).toBe(true);
});
