import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { GroupKeyRefusalNotice } from "../../stores/security-incidents/groupKeyRefusalNotices";
import { GroupKeyRefusalPaneBannerView } from "./GroupKeyRefusalPaneBanner";

afterEach(() => cleanup());

const carol: GroupKeyRefusalNotice = {
  group: "Design",
  id: "acme-design-carol",
  member: "Carol",
  organization: "Acme",
};
const nobody: GroupKeyRefusalNotice = {
  group: "Members",
  id: "acme-members",
  member: null,
  organization: null,
};

function show(notices: ReadonlyArray<GroupKeyRefusalNotice>) {
  let opened = 0;
  const banner = (
    shown: ReadonlyArray<GroupKeyRefusalNotice>,
    userId: string | null = "alice",
  ) => (
    <GroupKeyRefusalPaneBannerView
      notices={shown}
      onOpenSecurity={() => {
        opened += 1;
      }}
      userId={userId}
    />
  );
  const view = render(banner(notices));
  return {
    opened: () => opened,
    text: () => view.container.textContent ?? "",
    update: (
      shown: ReadonlyArray<GroupKeyRefusalNotice>,
      userId?: string | null,
    ) => view.rerender(banner(shown, userId)),
    view,
  };
}

test("the message names the group and the member and says what happened", () => {
  const { text } = show([carol]);
  expect(text()).toContain("The key of the group “Design” was not renewed");
  expect(text()).toContain(
    "The keys of Carol could not be verified, so the group “Design” in Acme keeps its old key.",
  );
  expect(text()).toContain(
    "Tearleads tries again by itself. That does not help if this device remembers wrong keys for a member. If this notice stays, the Security tab says what to do.",
  );
});

test("a refusal that is about nobody still names the group", () => {
  const { text } = show([nobody]);
  expect(text()).toContain(
    "The change was refused, so the group “Members” keeps its old key.",
  );
  expect(text()).toContain("Tearleads tries again by itself.");
  expect(text()).not.toContain("wrong keys");
});

test("several groups share one banner", () => {
  const { text, update, view } = show([carol, nobody]);
  expect(view.getAllByRole("status")).toHaveLength(1);
  expect(text()).toContain("The keys of some groups were not renewed");
  expect(text()).toContain("1 more notice like this.");
  update([nobody, carol]);
  expect(text()).toContain("remembers wrong keys for a member");
});

test("a dismissed message stays away, and the next one is shown", () => {
  const { text, update, view } = show([carol]);
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(text()).toBe("");
  update([carol, nobody]);
  expect(text()).toContain("The key of the group “Members” was not renewed");
  expect(text()).not.toContain("Carol");
});

test("a message that one user dismissed is shown to the next one", () => {
  const { text, update, view } = show([carol]);
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  update([carol], "bob");
  expect(text()).toContain("Carol");
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(text()).toBe("");
});

test("a dismissed message is shown again after the same user signs out and back in", () => {
  const { text, update, view } = show([carol]);
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(text()).toBe("");
  update([], null);
  update([carol], "alice");
  expect(text()).toContain("Carol");
});

test("a dismissed message is shown again if the refusal clears and recurs in the same session", () => {
  const { text, update, view } = show([carol]);
  fireEvent.click(view.getByRole("button", { name: "Dismiss" }));
  expect(text()).toBe("");
  update([], "alice");
  expect(text()).toBe("");
  update([carol], "alice");
  expect(text()).toContain("Carol");
});

test("the button leads to the Security tab", () => {
  const { opened, text, view } = show([carol]);
  fireEvent.click(view.getByRole("button", { name: "Open Security" }));
  expect(opened()).toBe(1);
  expect(text()).toBe("");
});
