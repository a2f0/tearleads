import { expect, test } from "bun:test";
import type { WsServerMessage } from "./wsServerFrames";
import {
  parseWsServerMessage,
  serializeWsServerMessage,
} from "./wsServerFrames";

const C1 = "11111111-1111-4111-8111-111111111111";
const ORG = "33333333-3333-4333-8333-333333333333";
const DOC = "44444444-4444-4444-8444-444444444444";

const controlFrames: WsServerMessage[] = [
  {
    declarationId: "d-1",
    containerIds: ["container-1"],
    type: "known_containers_ack",
  },
  {
    authorized: true,
    declarationId: "d-2",
    organizationId: ORG,
    type: "known_organizations_ack",
  },
  {
    authorized: true,
    declarationId: "d-3",
    organizationId: null,
    type: "known_organizations_ack",
  },
  { containerIds: [C1], type: "resync_required" },
  {
    organizationId: ORG,
    cursor: "eyJ2ZXJzaW9uIjo2fQ",
    type: "organization_read_model_changed",
  },
  { organizationId: ORG, type: "organization_read_model_access_revoked" },
];

const invalidationHints: WsServerMessage[] = [
  {
    containerIds: [C1],
    documentId: DOC,
    type: "document_update_created",
    updateIds: ["u-1"],
  },
  { containerIds: [C1], documentId: DOC, type: "document_update_created" },
  {
    containerIds: [C1],
    documentId: DOC,
    eventType: "document.link",
    type: "document_mutation_created",
  },
  {
    containerId: C1,
    eventType: "container.create",
    parentId: null,
    type: "container_mutation_created",
    updatedAt: "2026-09-03T00:00:00.000Z",
  },
  {
    containerId: C1,
    eventType: "container.move",
    parentId: C1,
    previousParentId: null,
    type: "container_mutation_created",
    updatedAt: "2026-09-03T00:00:00.000Z",
  },
  { containerIds: [C1], type: "container_path_changed" },
  { containerIds: [C1], type: "container_children_changed" },
  { type: "shared_with_you", userId: "user-1" },
  { fingerprint: "fp", type: "user_registered", userId: "user-1" },
  { keyEpoch: 2, type: "user_key_epoch_changed", userId: "user-1" },
];

test("every server frame round-trips through the shared serializer", () => {
  for (const frame of [...controlFrames, ...invalidationHints]) {
    expect(parseWsServerMessage(serializeWsServerMessage(frame))).toEqual(
      frame,
    );
  }
});

test("malformed and unknown server frames fail closed", () => {
  expect(parseWsServerMessage("not json")).toBeNull();
  expect(parseWsServerMessage(JSON.stringify(null))).toBeNull();
  expect(parseWsServerMessage(JSON.stringify({}))).toBeNull();
  expect(parseWsServerMessage(JSON.stringify({ type: "mystery" }))).toBeNull();
  // The retired reconnect-baseline frame is unknown and fails closed.
  expect(
    parseWsServerMessage(
      JSON.stringify({ containerIds: [], type: "interest_state" }),
    ),
  ).toBeNull();
  expect(
    parseWsServerMessage(
      JSON.stringify({ declarationId: "", type: "known_containers_ack" }),
    ),
  ).toBeNull();
  expect(
    parseWsServerMessage(
      JSON.stringify({
        authorized: "yes",
        declarationId: "d-1",
        organizationId: ORG,
        type: "known_organizations_ack",
      }),
    ),
  ).toBeNull();
  expect(
    parseWsServerMessage(
      JSON.stringify({ containerId: "", type: "resync_required" }),
    ),
  ).toBeNull();
  expect(
    parseWsServerMessage(
      JSON.stringify({
        organizationId: "not-a-uuid",
        cursor: "eyJ2ZXJzaW9uIjo2fQ",
        type: "organization_read_model_changed",
      }),
    ),
  ).toBeNull();
  expect(
    parseWsServerMessage(
      JSON.stringify({
        containerIds: [C1],
        documentId: DOC,
        eventType: "document.rename",
        type: "document_mutation_created",
      }),
    ),
  ).toBeNull();
  // A path-change hint names at least one held container.
  expect(
    parseWsServerMessage(
      JSON.stringify({ containerIds: [], type: "container_path_changed" }),
    ),
  ).toBeNull();
  // A withheld parent is omitted, never blanked: an empty id fails closed.
  expect(
    parseWsServerMessage(
      JSON.stringify({
        containerId: C1,
        eventType: "container.create",
        parentId: "",
        type: "container_mutation_created",
        updatedAt: "2026-09-03T00:00:00.000Z",
      }),
    ),
  ).toBeNull();
  // Key-epoch hints require a positive integer epoch and non-empty userId.
  for (const invalid of [
    { keyEpoch: 0, type: "user_key_epoch_changed", userId: "user-1" },
    { keyEpoch: -1, type: "user_key_epoch_changed", userId: "user-1" },
    { keyEpoch: 1.5, type: "user_key_epoch_changed", userId: "user-1" },
    { keyEpoch: 2, type: "user_key_epoch_changed", userId: "" },
  ]) {
    expect(parseWsServerMessage(JSON.stringify(invalid))).toBeNull();
  }
});

test("child-list refresh hints require at least one nonempty parent id", () => {
  for (const containerIds of [[], [""], [null]]) {
    expect(
      parseWsServerMessage(
        JSON.stringify({
          type: "container_children_changed",
          containerIds,
        }),
      ),
    ).toBeNull();
  }
});

test("an acknowledgement may carry the user's memberships revision", () => {
  const frame: WsServerMessage = {
    containerIds: [C1],
    declarationId: "d-1",
    organizationMembershipsRevision: "revision-1",
    type: "known_containers_ack",
  };
  expect(parseWsServerMessage(serializeWsServerMessage(frame))).toEqual(frame);
});

test("an acknowledgement without a usable memberships revision still parses, with none", () => {
  const acknowledgement: WsServerMessage = {
    containerIds: [C1],
    declarationId: "d-1",
    type: "known_containers_ack",
  };
  // An absent field is a server that does not send one; a malformed one must
  // not cost the client its ordering barrier. Either way the client reads.
  for (const frame of [
    acknowledgement,
    { ...acknowledgement, organizationMembershipsRevision: "" },
    { ...acknowledgement, organizationMembershipsRevision: "x".repeat(129) },
    { ...acknowledgement, organizationMembershipsRevision: 7 },
    { ...acknowledgement, organizationMembershipsRevision: null },
  ]) {
    const parsed = parseWsServerMessage(JSON.stringify(frame));
    expect(parsed).toEqual(acknowledgement);
    expect(
      parsed?.type === "known_containers_ack"
        ? parsed.organizationMembershipsRevision
        : "wrong tag",
    ).toBeUndefined();
  }
});

test("known_organizations_ack may carry readModelCursor and drops malformed values", () => {
  const withCursor: WsServerMessage = {
    authorized: true,
    declarationId: "d-org-1",
    organizationId: ORG,
    readModelCursor: "eyJ2ZXJzaW9uIjo2fQ",
    type: "known_organizations_ack",
  };
  expect(parseWsServerMessage(serializeWsServerMessage(withCursor))).toEqual(
    withCursor,
  );
  const withoutCursor: WsServerMessage = {
    authorized: true,
    declarationId: "d-org-1",
    organizationId: ORG,
    type: "known_organizations_ack",
  };
  for (const frame of [
    withoutCursor,
    { ...withoutCursor, readModelCursor: "" },
    { ...withoutCursor, readModelCursor: "not base64!" },
    { ...withoutCursor, readModelCursor: "x".repeat(513) },
    { ...withoutCursor, readModelCursor: 7 },
    { ...withoutCursor, readModelCursor: null },
  ]) {
    const parsed = parseWsServerMessage(JSON.stringify(frame));
    expect(parsed).toEqual(withoutCursor);
    expect(
      parsed?.type === "known_organizations_ack"
        ? parsed.readModelCursor
        : "wrong tag",
    ).toBeUndefined();
  }
});
