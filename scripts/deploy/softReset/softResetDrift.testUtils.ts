import { expect } from "bun:test";
import { validateResourceDrift } from "./softResetDrift";

// Synthetic Terraform observations only; never derived from private plans.
function managedStorageUpdate<T extends Record<string, unknown>>(
  address: string,
  before: T,
  after: T,
) {
  return {
    address,
    mode: "managed",
    change: {
      actions: ["update"],
      before,
      after,
      after_unknown: {} as unknown,
    },
  };
}

const NON_UPDATE_ACTIONS: readonly string[][] = [
  ["create"],
  ["delete"],
  ["delete", "create"],
  ["create", "delete"],
  ["read"],
  ["update", "no-op"],
  [],
];

export const INVALID_AFTER_UNKNOWN_SHAPES: readonly unknown[] = [
  undefined,
  null,
  true,
  false,
  [],
  "{}",
];

export function expectStorageDriftGuards(
  makeDrift: () => {
    address: string;
    mode: string;
    change: { actions: string[] };
  },
  rejectedAddresses: readonly string[],
): void {
  const message = "Terraform drift requires manual reconciliation.";
  for (const address of rejectedAddresses) {
    const drift = makeDrift();
    drift.address = address;
    expect(() => validateResourceDrift([drift], "storage")).toThrow(message);
  }
  expect(() => validateResourceDrift([makeDrift()], "postgres")).toThrow(
    message,
  );
  const dataMode = makeDrift();
  dataMode.mode = "data";
  expect(() => validateResourceDrift([dataMode], "storage")).toThrow(message);
  for (const actions of NON_UPDATE_ACTIONS) {
    const drift = makeDrift();
    drift.change.actions = actions;
    expect(() => validateResourceDrift([drift], "storage")).toThrow(message);
  }
}

export function bucketLocationDrift(tier: "prod" | "staging" = "prod") {
  const before: Record<string, unknown> & {
    location?: unknown;
    policy?: unknown;
  } = {
    id: `tearleads-blobs-${tier}`,
    account_id: "a".repeat(32),
    name: `tearleads-blobs-${tier}`,
    location: "enam",
    jurisdiction: "default",
    storage_class: "Standard",
    creation_date: "2026-01-01T00:00:00Z",
  };
  return managedStorageUpdate("cloudflare_r2_bucket.blobs", before, {
    ...before,
    location: "ENAM",
  } as typeof before);
}

export function metadataDrift(
  name: "database" | "main_protection",
  tier: "prod" | "staging" = "prod",
) {
  const path = `/organizations/tearleads/databases${name === "database" ? "" : `/tearleads-${tier}/branches/main`}`;
  const metadata =
    name === "database"
      ? { default_branch_table_count: 0 }
      : {
          has_roles: false,
          latest_image_version: "fixture-v1",
          stale_schema: false,
        };
  const observed = {
    ...metadata,
    ready: false,
    schema_last_updated_at: null,
    state: "pending",
    updated_at: "2026-01-01T00:00:00Z",
    id: `fixture-${name}`,
    name: name === "database" ? `tearleads-${tier}` : "main",
    deletion_protected: true,
    region: { slug: "us-east" },
    replicas: 0,
    cluster_size: "PS-5",
  };
  const refreshed = {
    ...observed,
    ...(name === "database"
      ? { default_branch_table_count: 42, open_deploy_requests_count: 0 }
      : {
          has_roles: true,
          latest_image_version: "fixture-v2",
          stale_schema: true,
        }),
    ready: true,
    schema_last_updated_at: "2026-01-02T00:00:00Z",
    state: "ready",
    updated_at: "2026-01-02T00:00:00Z",
  };
  const data =
    name === "database"
      ? { name: `tearleads-${tier}`, kind: "postgresql", replicas: 0 }
      : { deletion_protected: true };
  function snapshot(
    response: Record<string, unknown>,
  ): Record<string, unknown> & { api_data?: unknown; api_response?: unknown } {
    return {
      id: name === "database" ? `tearleads-${tier}` : "main",
      object_id: name === "database" ? null : "main",
      path,
      read_path: name === "database" ? null : path,
      update_path: name === "database" ? null : path,
      destroy_path: name === "database" ? null : path,
      data: JSON.stringify(data),
      ignore_server_additions: true,
      api_data: Object.fromEntries(
        Object.entries(response).map(([key, value]) => [
          key,
          typeof value === "string" ? value : JSON.stringify(value),
        ]),
      ),
      api_response: JSON.stringify(response),
    };
  }
  return {
    address: `restapi_object.${name}`,
    mode: "managed",
    type: "restapi_object",
    name,
    provider_name: "registry.terraform.io/mastercard/restapi",
    change: {
      actions: ["update"],
      before: snapshot(observed),
      after: snapshot(refreshed),
      after_unknown: {},
    },
  };
}

export function tokenModifiedOnDrift(tier: "prod" | "staging" = "prod") {
  const before: Record<string, unknown> & {
    modified_on?: unknown;
    policies?: unknown;
  } = {
    id: "fixture-token-id",
    account_id: "a".repeat(32),
    name: `tearleads-blobs-${tier}-objects`,
    issued_on: "2026-01-01T00:00:00Z",
    modified_on: "2026-01-01T00:00:00Z",
    last_used_on: null,
    condition: null,
    status: "active",
    expires_on: null,
    not_before: null,
    value: "fixture-token-value",
    policies: [
      {
        effect: "allow",
        resources: JSON.stringify({
          [`com.cloudflare.edge.r2.bucket.${"a".repeat(32)}_default_tearleads-blobs-${tier}`]:
            "*",
        }),
        permission_groups: [{ id: "2efd5506f9c8494dacb1fa10a3e7d5b6" }],
      },
    ],
  };
  return managedStorageUpdate(
    "module.storage.cloudflare_account_token.objects",
    before,
    {
      ...structuredClone(before),
      modified_on: "2026-01-01T00:00:01Z",
    } as typeof before,
  );
}
