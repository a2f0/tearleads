import { expect, test } from "bun:test";
import {
  MAX_WS_CLIENT_MESSAGE_BYTES,
  MAX_WS_INTEREST_CONTAINER_IDS,
  parseWsClientDeclaration,
  serializeWsClientDeclaration,
  type WsClientDeclaration,
} from "./wsClientDeclarations";

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const ORG = "33333333-3333-4333-8333-333333333333";

test("parses every client declaration tag", () => {
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers",
        containerIds: [C1, C2],
        declarationId: "d-1",
      }),
    ),
  ).toEqual({
    containerIds: [C1, C2],
    declarationId: "d-1",
    type: "known_containers",
  });
  expect(
    parseWsClientDeclaration(
      JSON.stringify({ type: "known_containers.add", containerIds: [C1] }),
    ),
  ).toEqual({ containerIds: [C1], type: "known_containers.add" });
  expect(
    parseWsClientDeclaration(
      JSON.stringify({ type: "known_containers.remove", containerIds: [C1] }),
    ),
  ).toEqual({ containerIds: [C1], type: "known_containers.remove" });
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_organizations",
        declarationId: "d-2",
        organizationIds: [ORG],
      }),
    ),
  ).toEqual({
    declarationId: "d-2",
    organizationIds: [ORG],
    type: "known_organizations",
  });
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_organizations",
        declarationId: "d-3",
        organizationIds: [],
      }),
    ),
  ).toEqual({
    declarationId: "d-3",
    organizationIds: [],
    type: "known_organizations",
  });
});

test("omitted container ids stay omitted rather than defaulting", () => {
  expect(
    parseWsClientDeclaration(JSON.stringify({ type: "known_containers" })),
  ).toEqual({ type: "known_containers" });
});

test("round-trips through the shared serializer", () => {
  const declaration: WsClientDeclaration = {
    containerIds: [C1],
    declarationId: "d-1",
    type: "known_containers",
  };
  expect(
    parseWsClientDeclaration(serializeWsClientDeclaration(declaration)),
  ).toEqual(declaration);
});

test("malformed, unknown, and oversized declarations fail closed", () => {
  expect(parseWsClientDeclaration("not json")).toBeNull();
  expect(parseWsClientDeclaration(JSON.stringify(null))).toBeNull();
  expect(parseWsClientDeclaration(JSON.stringify([C1]))).toBeNull();
  expect(parseWsClientDeclaration(JSON.stringify({}))).toBeNull();
  expect(
    parseWsClientDeclaration(JSON.stringify({ type: "unknown_tag" })),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({ type: "known_containers", containerIds: "nope" }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({ type: "known_containers", containerIds: ["not-uuid"] }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers",
        containerIds: [C1],
        declarationId: "x".repeat(129),
      }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers",
        containerIds: Array.from(
          { length: MAX_WS_INTEREST_CONTAINER_IDS + 1 },
          () => C1,
        ),
      }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({ type: "known_organizations", organizationIds: [ORG] }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_organizations",
        declarationId: "d-1",
        organizationIds: [ORG, ORG],
      }),
    ),
  ).toBeNull();
  expect(
    parseWsClientDeclaration(
      `{"type":"known_containers","pad":"${"x".repeat(MAX_WS_CLIENT_MESSAGE_BYTES)}"}`,
    ),
  ).toBeNull();
});

test("a known_containers declaration may name the memberships revision its client holds", () => {
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers",
        containerIds: [C1],
        declarationId: "d-1",
        organizationMembershipsRevision: "revision-1",
      }),
    ),
  ).toEqual({
    containerIds: [C1],
    declarationId: "d-1",
    organizationMembershipsRevision: "revision-1",
    type: "known_containers",
  });
  // Only the full declaration asks: an incremental one drops the field.
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers.add",
        containerIds: [C1],
        organizationMembershipsRevision: "revision-1",
      }),
    ),
  ).toEqual({ containerIds: [C1], type: "known_containers.add" });
});

test("a malformed memberships revision reads as absent, never as a refused declaration", () => {
  for (const revision of ["", "x".repeat(129), 7, null, ["revision-1"]]) {
    const parsed = parseWsClientDeclaration(
      JSON.stringify({
        type: "known_containers",
        containerIds: [C1],
        declarationId: "d-1",
        organizationMembershipsRevision: revision,
      }),
    );
    expect(parsed).toEqual({
      containerIds: [C1],
      declarationId: "d-1",
      type: "known_containers",
    });
    expect(
      parsed?.type === "known_containers"
        ? parsed.organizationMembershipsRevision
        : "wrong tag",
    ).toBeUndefined();
  }
});

test("a known_organizations declaration may name a readModelCursor and drops malformed values", () => {
  expect(
    parseWsClientDeclaration(
      JSON.stringify({
        type: "known_organizations",
        declarationId: "d-org-1",
        organizationIds: [ORG],
        readModelCursor: "eyJ2ZXJzaW9uIjo2fQ",
      }),
    ),
  ).toEqual({
    declarationId: "d-org-1",
    organizationIds: [ORG],
    readModelCursor: "eyJ2ZXJzaW9uIjo2fQ",
    type: "known_organizations",
  });
  for (const readModelCursor of ["", "not base64!", "x".repeat(513), 7, null]) {
    const parsed = parseWsClientDeclaration(
      JSON.stringify({
        type: "known_organizations",
        declarationId: "d-org-2",
        organizationIds: [ORG],
        readModelCursor,
      }),
    );
    expect(parsed).toEqual({
      declarationId: "d-org-2",
      organizationIds: [ORG],
      type: "known_organizations",
    });
    expect(
      parsed?.type === "known_organizations"
        ? parsed.readModelCursor
        : "wrong tag",
    ).toBeUndefined();
  }
});
