import { expect, spyOn, test } from "bun:test";
import type {
  RemoveUserDeviceOutcome,
  RenameUserDeviceOutcome,
  Tearleads,
  UserDeviceSummary,
} from "@tearleads/client-sdk";
import {
  act,
  fireEvent,
  type RenderResult,
  waitFor,
} from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  isolateIdentityRuntime,
  renderInIdentityRuntime,
} from "../../../../test/helpers/identity/renderInIdentityRuntime";
import { IdentityManagerDevicesSection } from "./IdentityManagerDevicesSection";

isolateIdentityRuntime();

const laptop: UserDeviceSummary = {
  addedAt: "2026-12-04T01:00:00.000Z",
  descriptor: null,
  deviceId: "66666666-6666-4666-8666-666666666666",
  isThisInstall: false,
  label: "Old laptop",
};

/**
 * Renders the section over an SDK whose list answers `listed()` and counts its
 * reads, so a test can see the list read again.
 */
async function renderSection(
  listed: () => UserDeviceSummary[],
  stub: (sdk: Tearleads) => void,
) {
  const reads = { count: 0 };
  const { view } = await renderInIdentityRuntime(
    <IdentityManagerDevicesSection />,
    {
      onSdk: (sdk) => {
        spyOn(sdk, "requestWebSocketTicket").mockResolvedValue(null);
        spyOn(sdk.devices, "list").mockImplementation(async () => {
          reads.count += 1;
          return listed();
        });
        stub(sdk);
      },
    },
  );
  return { reads, view };
}

function saveButton(view: RenderResult): HTMLButtonElement {
  return view.getByRole("button", { name: "Save" }) as HTMLButtonElement;
}

test("renames once per submit, only when the name changes, and rereads a removed device", async () => {
  let devices = [laptop];
  const renames: Array<string | null> = [];
  const pending = createDeferred<RenameUserDeviceOutcome>();
  const { reads, view } = await renderSection(
    () => devices,
    (sdk) => {
      spyOn(sdk.devices, "rename").mockImplementation((_deviceId, label) => {
        renames.push(label);
        return pending.promise;
      });
    },
  );
  await waitFor(() => {
    expect(view.getByText("Old laptop")).toBeTruthy();
  });

  fireEvent.click(view.getByRole("button", { name: "Rename" }));
  const name = view.getByLabelText("Device name");
  // The name it has, however spaced, would only add a chain version.
  expect(saveButton(view).disabled).toBe(true);
  fireEvent.change(name, { target: { value: "  Old laptop " } });
  expect(saveButton(view).disabled).toBe(true);
  const form = saveButton(view).closest("form");
  if (!form) throw new Error("the rename form renders");
  act(() => {
    fireEvent.submit(form);
  });
  expect(renames).toEqual([]);
  // Clearing a name is a change.
  fireEvent.change(name, { target: { value: " " } });
  expect(saveButton(view).disabled).toBe(false);
  fireEvent.change(name, { target: { value: "Work laptop" } });

  // Two submits before React renders the first: one rename.
  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  await waitFor(() => {
    expect(renames).toEqual(["Work laptop"]);
  });

  // Another device removed it meanwhile: the list is read again, and the
  // reason stays beside it.
  const readsBefore = reads.count;
  devices = [];
  await act(async () => {
    pending.resolve({ status: "not_active" });
  });
  await waitFor(() => {
    expect(view.getByText("No active devices found.")).toBeTruthy();
  });
  expect(reads.count).toBe(readsBefore + 1);
  expect(view.getByRole("alert").textContent).toContain(
    "That device is no longer active.",
  );
  expect(renames).toHaveLength(1);
});

/** Removes the listed laptop, and confirms it. */
async function removeOldLaptop(view: RenderResult) {
  await waitFor(() => {
    expect(view.getByText("Old laptop")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Remove" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Remove Device" }));
  });
}

test("removes once per confirm and rereads a device already removed", async () => {
  let devices = [laptop];
  const removals: string[] = [];
  const pending = createDeferred<RemoveUserDeviceOutcome>();
  const { reads, view } = await renderSection(
    () => devices,
    (sdk) => {
      spyOn(sdk.devices, "remove").mockImplementation((deviceId) => {
        removals.push(deviceId);
        return pending.promise;
      });
    },
  );
  await waitFor(() => {
    expect(view.getByText("Old laptop")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Remove" }));
  const form = view
    .getByRole("button", { name: "Remove Device" })
    .closest("form");
  if (!form) throw new Error("the confirmation renders");

  act(() => {
    fireEvent.submit(form);
    fireEvent.submit(form);
  });
  await waitFor(() => {
    expect(removals).toEqual([laptop.deviceId]);
  });

  const readsBefore = reads.count;
  devices = [];
  await act(async () => {
    pending.resolve({ status: "not_active" });
  });
  await waitFor(() => {
    expect(view.getByText("No active devices found.")).toBeTruthy();
  });
  expect(reads.count).toBe(readsBefore + 1);
  expect(view.getByRole("alert").textContent).toContain(
    "That device was already removed.",
  );
  expect(removals).toHaveLength(1);
});

for (const [name, canList] of [
  ["and the list is read again", true],
  ["also while the list cannot be read", false],
] as const) {
  test(`a removal without an answer says what happens next, ${name}`, async () => {
    let listed = () => [laptop];
    const { view } = await renderSection(
      () => listed(),
      (sdk) => {
        spyOn(sdk.devices, "remove").mockImplementation(async () => {
          listed = () => {
            if (!canList) throw new Error("offline");
            return [];
          };
          return {
            mayBeRemoved: true,
            reason: "the connection was lost",
            status: "unavailable",
          };
        });
      },
    );
    await removeOldLaptop(view);
    await waitFor(() => {
      expect(view.getByRole("alert").textContent).toContain(
        "this device may already be removed. Keep the app open and connected",
      );
    });
    expect(view.queryByText("Old laptop") === null).toBe(canList);
  });
}

test("a platform save that finds the device gone reads the list again", async () => {
  let devices = [laptop];
  const { reads, view } = await renderSection(
    () => devices,
    (sdk) => {
      spyOn(sdk.devices, "updateDescriptor").mockImplementation(async () => {
        devices = [];
        return { status: "not_active" };
      });
    },
  );
  await waitFor(() => {
    expect(view.getByText("Old laptop")).toBeTruthy();
  });
  const readsBefore = reads.count;
  fireEvent.click(view.getByRole("button", { name: "Edit platform" }));
  fireEvent.change(view.getByLabelText("Platform"), {
    target: { value: "desktop" },
  });
  await act(async () => {
    fireEvent.click(saveButton(view));
  });
  await waitFor(() => {
    expect(view.getByText("No active devices found.")).toBeTruthy();
  });
  expect(reads.count).toBe(readsBefore + 1);
  expect(view.getByRole("alert").textContent).toContain(
    "That device is no longer active.",
  );
});

test("a rename that finishes after the section unmounts changes nothing", async () => {
  const pending = createDeferred<RenameUserDeviceOutcome>();
  const { reads, view } = await renderSection(
    () => [laptop],
    (sdk) => {
      spyOn(sdk.devices, "rename").mockReturnValue(pending.promise);
    },
  );
  await waitFor(() => {
    expect(view.getByText("Old laptop")).toBeTruthy();
  });
  fireEvent.click(view.getByRole("button", { name: "Rename" }));
  fireEvent.change(view.getByLabelText("Device name"), {
    target: { value: "Work laptop" },
  });
  await act(async () => {
    fireEvent.click(saveButton(view));
  });
  const readsBefore = reads.count;
  view.unmount();
  await act(async () => {
    pending.resolve({ label: "Work laptop", status: "renamed" });
  });
  // A rename still current would read the list again.
  expect(reads.count).toBe(readsBefore);
});

test("a commit that throws shows why and leaves the row editable", async () => {
  const { view } = await renderSection(
    () => [laptop],
    (sdk) => {
      spyOn(sdk.devices, "remove").mockRejectedValue(new Error("Network down"));
      // Something thrown that is not an Error reads as the generic failure.
      spyOn(sdk.devices, "rename").mockRejectedValue("offline");
    },
  );
  await removeOldLaptop(view);
  await waitFor(() => {
    expect(view.getByRole("alert").textContent).toContain("Network down");
  });
  expect(view.queryByRole("button", { name: "Remove Device" })).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Rename" }));
  fireEvent.change(view.getByLabelText("Device name"), {
    target: { value: "Work laptop" },
  });
  await act(async () => {
    fireEvent.click(saveButton(view));
  });
  await waitFor(() => {
    expect(view.getByRole("alert").textContent).toContain(
      "Could not rename device.",
    );
  });
  // Back to idle: the row can be renamed again.
  expect(
    (view.getByRole("button", { name: "Rename" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
});
