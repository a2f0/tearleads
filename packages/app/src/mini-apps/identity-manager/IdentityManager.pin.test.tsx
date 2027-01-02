import { expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/react";
import { installIndexedDb } from "../../../test/helpers/fakeIndexedDb";
import { createIdentityManagerHostConfig } from "../../../test/helpers/identity/identityManagerTestRuntime";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../test/helpers/identity/renderInIdentityRuntime";
import { IdentityManager } from "./IdentityManager";

const restores = isolateIdentityRuntime();

test("PIN lock setup waits for a generated local key pair", async () => {
  // PIN locking only asks whether the browser has an IndexedDB.
  installIndexedDb(restores, globalThis.indexedDB ?? {});
  const { view } = await renderInIdentityRuntime(<IdentityManager />, {
    hostConfig: createIdentityManagerHostConfig({
      browserManagedKeyring: true,
    }),
  });

  fireEvent.click(view.getByRole("button", { name: "PIN Lock" }));

  await waitFor(() => {
    expect(
      view.getByText("Generate a key pair first to enable PIN locking."),
    ).toBeTruthy();
  });
});
