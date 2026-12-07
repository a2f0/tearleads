import { isPlainObject } from "@tearleads/validators/isPlainObject";
import { computeKeyingDomainHash } from "./canonical";
import type { KeyingCanonicalJson } from "./canonicalJsonTypes";

/*
 * Shape guard shared by the API and the client SDK for untrusted values that
 * become KeyingCanonicalJson: finite scalars, dense arrays, and plain objects,
 * with no reference cycles. It checks shape only; serializeKeyingCanonicalJson
 * still rejects negative zero, ill-formed Unicode, undefined properties, and
 * nesting past 128 levels.
 */

interface CanonicalJsonFrame {
  readonly leave?: object;
  readonly value?: unknown;
}

function isCanonicalJsonScalar(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function pushCanonicalJsonChildren(
  value: unknown,
  active: WeakSet<object>,
  pending: CanonicalJsonFrame[],
): boolean {
  if (Array.isArray(value)) {
    if (active.has(value)) {
      return false;
    }
    active.add(value);
    pending.push({ leave: value });
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) {
        return false;
      }
      pending.push({ value: value[index] });
    }
    return true;
  }

  if (!isPlainObject(value) || active.has(value)) {
    return false;
  }
  active.add(value);
  pending.push({ leave: value });
  for (const key of Object.keys(value)) {
    pending.push({ value: Reflect.get(value, key) });
  }
  return true;
}

export function isKeyingCanonicalJson(
  value: unknown,
): value is KeyingCanonicalJson {
  const pending: CanonicalJsonFrame[] = [{ value }];
  const active = new WeakSet<object>();

  while (pending.length > 0) {
    const frame = pending.pop();
    if (!frame) {
      break;
    }

    if (frame.leave) {
      active.delete(frame.leave);
      continue;
    }

    if (isCanonicalJsonScalar(frame.value)) {
      continue;
    }

    if (!pushCanonicalJsonChildren(frame.value, active, pending)) {
      return false;
    }
  }

  return true;
}

export function readKeyingCanonicalJson(
  value: unknown,
  label: string,
): KeyingCanonicalJson {
  if (!isKeyingCanonicalJson(value)) {
    throw new Error(`${label} must be canonical JSON`);
  }

  return value;
}

/**
 * Domain-separated SHA-256 hex of a container KEK level's canonical wire JSON
 * (`tearleads.keying.container-kek-level-citation`). `containerManifestHistory`
 * travels explicitly on `CitedContainerKekLevel`, so it is normalized to `[]`
 * before hashing: authored KEK levels and unchanged levels whose manifest
 * history grew share the same digest (#3396). Null when the level is not
 * canonical JSON, so it is never cited and always travels.
 */
export async function computeContainerKekLevelDigest(
  level: unknown,
): Promise<string | null> {
  if (!isKeyingCanonicalJson(level)) return null;
  const payload =
    isPlainObject(level) && Object.hasOwn(level, "containerManifestHistory")
      ? { ...level, containerManifestHistory: [] }
      : level;
  try {
    return await computeKeyingDomainHash(
      "tearleads.keying.container-kek-level-citation",
      payload,
    );
  } catch {
    return null;
  }
}

/**
 * Domain-separated SHA-256 hex of an access-manifest bundle exactly as a
 * writer projection serves it (`event`, `manifest`, `manifestHash` and the
 * served `state`). A mutation acknowledgement names it, so the author stores
 * exactly the bytes a later projection would serve, and only when its own
 * plan produces the same digest. Null when the bundle is not canonical JSON.
 */
export async function computeAccessManifestBundleDigest(bundle: {
  readonly event: unknown;
  readonly manifest: unknown;
  readonly manifestHash: string;
  readonly state: unknown;
}): Promise<string | null> {
  const served = {
    event: bundle.event,
    manifest: bundle.manifest,
    manifestHash: bundle.manifestHash,
    state: bundle.state,
  };
  if (!isKeyingCanonicalJson(served)) return null;
  try {
    return await computeKeyingDomainHash(
      "tearleads.keying.access-manifest-bundle-citation",
      served,
    );
  } catch {
    return null;
  }
}
