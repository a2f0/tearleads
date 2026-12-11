import { afterEach, expect, test } from "bun:test";
import { cleanup, render, within } from "@testing-library/react";
import { IdentityDeviceChain } from "./IdentityDeviceChain";

afterEach(cleanup);

test("shows the chain's length, size, devices, and key epoch", () => {
  const view = render(
    <IdentityDeviceChain
      deviceChain={{
        activeDeviceCount: 1,
        byteLength: 4710,
        headStoredAt: "2026-09-05T12:00:00.000Z",
        keyEpoch: 2,
        length: 1,
        removedDeviceCount: 3,
      }}
    />,
  );
  const chain = within(view.getByRole("group", { name: "Device chain" }));
  expect(chain.getByText("1 state")).toBeTruthy();
  expect(chain.getByText("4.6 KB")).toBeTruthy();
  expect(chain.getByText("1 active, 3 removed")).toBeTruthy();
  expect(chain.getByText("2")).toBeTruthy();
});

test("says when the identity stores no chain", () => {
  const view = render(<IdentityDeviceChain deviceChain={null} />);
  expect(view.queryByRole("group", { name: "Device chain" })).toBeNull();
  expect(view.getByText("No device chain stored.")).toBeTruthy();
});
