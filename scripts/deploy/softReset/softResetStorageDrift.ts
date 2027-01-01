import { isDeepStrictEqual } from "node:util";

type StorageRecord = Record<string, unknown> & {
  address?: unknown;
  mode?: unknown;
  change?: unknown;
  actions?: unknown;
  after_unknown?: unknown;
  before?: unknown;
  after?: unknown;
};

function record(value: unknown): StorageRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function identifiedResource(value: unknown) {
  const fields = record(value);
  if (
    !fields ||
    !["id", "account_id", "name"].every(
      (key) => typeof fields[key] === "string" && fields[key] !== "",
    )
  )
    return undefined;
  return fields;
}

function storageSingleFieldUpdate(
  resource: StorageRecord,
  stack: string,
  address: string,
  exemptField: string,
): { readonly before: unknown; readonly after: unknown } | undefined {
  if (
    stack !== "storage" ||
    resource.address !== address ||
    resource.mode !== "managed"
  )
    return undefined;
  const change = record(resource.change);
  if (
    !change ||
    !isDeepStrictEqual(change.actions, ["update"]) ||
    (Object.hasOwn(change, "after_unknown") &&
      !isDeepStrictEqual(change.after_unknown, {}))
  )
    return undefined;
  const before = identifiedResource(change.before);
  const after = identifiedResource(change.after);
  if (!before || !after) return undefined;
  const { [exemptField]: oldValue, ...oldValues } = before;
  const { [exemptField]: newValue, ...newValues } = after;
  if (!isDeepStrictEqual(oldValues, newValues)) return undefined;
  return { before: oldValue, after: newValue };
}

export function bucketLocationCasingOnly(
  resource: StorageRecord,
  stack: string,
) {
  const field = storageSingleFieldUpdate(
    resource,
    stack,
    "cloudflare_r2_bucket.blobs",
    "location",
  );
  // Cloudflare 5.30's finite location codes, not a generic string normalizer.
  // IDs, credentials, policy and every unlisted field still compare exactly.
  return (
    field !== undefined &&
    typeof field.before === "string" &&
    typeof field.after === "string" &&
    /^(apac|eeur|enam|weur|wnam|oc)$/i.test(field.before) &&
    field.before !== field.after &&
    field.before.toLowerCase() === field.after.toLowerCase()
  );
}

function timestamp(value: unknown) {
  return typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)
    ? Date.parse(value)
    : Number.NaN;
}

export function tokenModifiedOnOnly(resource: StorageRecord, stack: string) {
  const field = storageSingleFieldUpdate(
    resource,
    stack,
    "module.storage.cloudflare_account_token.objects",
    "modified_on",
  );
  // This computed timestamp may settle after creation. Token identity,
  // credentials, status, expiry and serialized permissions remain exact.
  return (
    field !== undefined && timestamp(field.after) > timestamp(field.before)
  );
}
