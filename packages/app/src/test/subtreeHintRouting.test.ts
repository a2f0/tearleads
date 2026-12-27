import { describe, expect, it } from "bun:test";
import {
  isMswSubtreeHintEvent,
  scopeMswSubtreeHint,
} from "../../test/helpers/msw/subtreeHintRouting";

describe("scopeMswSubtreeHint user_key_epoch_changed", () => {
  const event = {
    containerIds: ["folder-f"],
    containerPaths: { "folder-f": ["root-alice", "folder-f"] },
    keyEpoch: 2,
    origin: { sessionId: "bob-a", userId: "bob" },
    recipientUserIds: ["bob", "carol"],
    type: "user_key_epoch_changed",
    userId: "bob",
  };

  it("classifies user_key_epoch_changed as a scoped hint event", () => {
    expect(isMswSubtreeHintEvent(event)).toBe(true);
  });

  it("delivers only public fields to org co-members and ancestor watchers", () => {
    const expected = {
      keyEpoch: 2,
      type: "user_key_epoch_changed",
      userId: "bob",
    };
    expect(scopeMswSubtreeHint(event, new Set(), "carol")).toEqual(expected);
    expect(
      scopeMswSubtreeHint(event, new Set(["root-alice"]), "alice"),
    ).toEqual(expected);
  });

  it("fails closed for sibling watchers and unrelated users", () => {
    expect(
      scopeMswSubtreeHint(event, new Set(["sibling-s"]), "dave"),
    ).toBeNull();
    expect(scopeMswSubtreeHint(event, new Set(), "eve")).toBeNull();
  });
});
