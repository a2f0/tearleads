import type { CommandInput } from "../cliContext";
import { formatIdentitySummary, type SavedIdentity } from "../identityIndex";
import { legalTermsAgreement } from "../legalTerms";
import { plural } from "../plural";
import { printable } from "../printable";
import { normalizeRecoveryKey } from "../recoveryKey";
import { RECOVERY_KEY_SERVICE } from "../recoveryKeyStore";
import { registerAccount } from "../registerAccount";
import {
  assertLabelAvailable,
  loadSavedIdentity,
  removeAllSavedIdentities,
  removeSavedIdentity,
  saveIdentity,
} from "../savedIdentities";
import { type CliSession, type SessionOptions, withSession } from "../session";
import { deriveSigningFingerprint } from "../signingFingerprint";
import type { StoreRequest } from "../storage/openStore";
import { clearIdentityLocalData, clearLocalData } from "./storage";

/** Either a one-time `--key-stdin` key or a saved identity from the store. */
export type SessionCredential =
  | {
      readonly kind: "one-time";
      readonly recoveryKey: string;
    }
  | {
      readonly identity: SavedIdentity;
      readonly kind: "saved";
      readonly recoveryKey: string;
    };

function indexLockOptions(input: CommandInput) {
  return {
    dataDir: input.context.dataDir,
    waitMs: input.context.storeWaitMs,
  };
}

/** The API a command talks to: `--api-url`, or else the target's. */
export function apiBaseUrl(input: CommandInput): string {
  return input.apiUrl ?? input.context.apiBaseUrl(input.target);
}

/** How messages name the API: the target, or the `--api-url` origin. */
export function apiLabel(input: CommandInput): string {
  return input.apiUrl ?? input.target;
}

/** The credential a command signs in with, or the "log in first" error. */
export async function requireCredential({
  context,
  identity,
  keyFromStdin,
  target,
}: CommandInput): Promise<SessionCredential> {
  if (keyFromStdin) {
    return {
      kind: "one-time",
      recoveryKey: normalizeRecoveryKey(
        await context.readRecoveryKey("Recovery key: "),
      ),
    };
  }
  const resolved = await loadSavedIdentity(context.keyStore, target, identity);
  return {
    identity: resolved.identity,
    kind: "saved",
    recoveryKey: resolved.recoveryKey,
  };
}

type SavedSessionOptions = Pick<
  SessionOptions,
  "documentProjectors" | "verificationDeadline" | "automaticSessionRenewal"
> & {
  /** Start from an empty device whatever the command line says. */
  readonly ephemeral?: boolean;
};

/**
 * The store a command keeps its local data in, or none. A one-time key, an
 * `--api-url` origin, and `--ephemeral` all leave nothing behind, and a
 * platform with no data directory has nowhere to keep it.
 */
export function commandStore(input: CommandInput): StoreRequest | undefined {
  const { context, target } = input;
  if (
    input.ephemeral ||
    input.keyFromStdin ||
    input.apiUrl !== undefined ||
    context.dataDir === null
  ) {
    return undefined;
  }
  return {
    dataDir: context.dataDir,
    onWait: (holderPid) =>
      context.stderr(
        `Waiting for another tearleads command${holderPid === null ? "" : ` (process ${holderPid})`} to finish with this account's local data...`,
      ),
    target,
    waitMs: context.storeWaitMs,
  };
}

/**
 * Runs `work` signed in with the target's active (or `--identity`) saved
 * recovery key, or with `--key-stdin` a one-time key read for this command.
 */
export async function withSavedSession<T>(
  input: CommandInput,
  work: (session: CliSession) => Promise<T>,
  options: SavedSessionOptions = {},
): Promise<T> {
  return withCredential(input, await requireCredential(input), work, options);
}

/** `withSavedSession` with a credential `requireCredential` already returned. */
export async function withCredential<T>(
  input: CommandInput,
  credential: SessionCredential,
  work: (session: CliSession) => Promise<T>,
  { ephemeral, ...options }: SavedSessionOptions = {},
): Promise<T> {
  return withSession(
    {
      apiBaseUrl: apiBaseUrl(input),
      expectedSigningFingerprint:
        credential.kind === "saved"
          ? credential.identity.signingFingerprint
          : undefined,
      registerShutdown: input.context.registerShutdown,
      recoveryKey: credential.recoveryKey,
      ...options,
      store: ephemeral ? undefined : commandStore(input),
      tracer: input.tracer,
    },
    work,
  );
}

export async function login(input: CommandInput): Promise<void> {
  const { context, label, target, tracer } = input;
  const recoveryKey = normalizeRecoveryKey(
    await context.readRecoveryKey("Recovery key: "),
  );
  // Check label conflicts before opening an API session.
  if (label !== undefined) {
    const signingFingerprint = await deriveSigningFingerprint(recoveryKey);
    await assertLabelAvailable(
      context.keyStore,
      target,
      signingFingerprint,
      label,
    );
  }
  // Prove the key signs in before keeping it.
  const { signingFingerprint, userId } = await withSession(
    { apiBaseUrl: context.apiBaseUrl(target), recoveryKey, tracer },
    async (session) => {
      const fingerprint = session.sdk.identity.signingFingerprint;
      if (!fingerprint) {
        throw new Error("The signed-in session has no signing fingerprint.");
      }
      return { signingFingerprint: fingerprint, userId: session.userId };
    },
  );
  const saved = await tracer.span(
    `save recovery key in ${context.keyStore.label}`,
    () =>
      saveIdentity(
        context.keyStore,
        target,
        { label, recoveryKey, signingFingerprint, userId },
        indexLockOptions(input),
      ),
  );
  context.stdout(printable(`Signed in to ${target} as ${userId}.`));
  context.stdout(
    printable(
      `Saved identity ${formatIdentitySummary(saved)} in ${context.keyStore.label} as the active ${target} identity.`,
    ),
  );
}

export async function register(input: CommandInput): Promise<void> {
  const { context, keyFromStdin, label, target, tracer } = input;
  const recoveryKey = normalizeRecoveryKey(
    await context.readRecoveryKey("Recovery key: "),
  );
  // Check label conflicts before asking for terms or creating an account.
  if (!keyFromStdin && label !== undefined) {
    const signingFingerprint = await deriveSigningFingerprint(recoveryKey);
    await assertLabelAvailable(
      context.keyStore,
      target,
      signingFingerprint,
      label,
    );
  }
  const account = await registerAccount({
    agreeToLegalTerms: legalTermsAgreement(input),
    apiBaseUrl: apiBaseUrl(input),
    recoveryKey,
    tracer,
  });
  context.stdout(
    printable(
      account.created
        ? `Registered ${account.userId} on ${apiLabel(input)}.`
        : `This recovery key already has an account on ${apiLabel(input)}: ${account.userId}.`,
    ),
  );
  if (keyFromStdin) return;
  const saved = await tracer.span(
    `save recovery key in ${context.keyStore.label}`,
    () =>
      saveIdentity(
        context.keyStore,
        target,
        {
          label,
          recoveryKey,
          signingFingerprint: account.signingFingerprint,
          userId: account.userId,
        },
        indexLockOptions(input),
      ),
  );
  context.stdout(
    printable(
      `Saved identity ${formatIdentitySummary(saved)} in ${context.keyStore.label} as the active ${target} identity.`,
    ),
  );
}

async function logoutAllIdentities(input: CommandInput): Promise<void> {
  const { context, target } = input;
  const result = await removeAllSavedIdentities(
    context.keyStore,
    target,
    indexLockOptions(input),
  );
  switch (result.status) {
    case "none":
      context.stdout(
        result.legacyRemoved
          ? `Removed the legacy ${target} recovery key from ${context.keyStore.label}.`
          : `No ${target} recovery keys were saved.`,
      );
      break;
    case "damaged-index-cleared": {
      context.stdout(
        `Removed the damaged ${target} saved-identities index from ${context.keyStore.label}.`,
      );
      const removed = result.salvagedKeys + (result.legacyRemoved ? 1 : 0);
      if (removed > 0) {
        context.stdout(
          `Removed ${plural(removed, `${target} recovery key`)} from ${context.keyStore.label}.`,
        );
      }
      context.stdout(
        `Other ${target} recovery keys that could not be read from the damaged index may remain under ${RECOVERY_KEY_SERVICE} in ${context.keyStore.label}.`,
      );
      break;
    }
    case "removed": {
      const totalRemoved = result.removedKeys + (result.legacyRemoved ? 1 : 0);
      if (totalRemoved > 0) {
        context.stdout(
          `Removed ${plural(totalRemoved, `${target} recovery key`)} from ${context.keyStore.label}.`,
        );
      } else {
        context.stdout(
          `Removed ${plural(result.removedEntries, `saved ${target} identity`, `saved ${target} identities`)} (no recovery keys were found in ${context.keyStore.label}).`,
        );
      }
      break;
    }
  }
  // The keys go first: a store another command is using fails this step,
  // and that must not leave any key behind.
  await clearLocalData(context, target, true);
}

export async function logout(input: CommandInput): Promise<void> {
  const { context, identity, logoutAll, target } = input;
  if (logoutAll) {
    await logoutAllIdentities(input);
    return;
  }
  const result = await removeSavedIdentity(
    context.keyStore,
    target,
    identity,
    indexLockOptions(input),
  );
  if (result.status === "none") {
    context.stdout(
      result.legacyRemoved
        ? `Removed the legacy ${target} recovery key from ${context.keyStore.label}.`
        : `No ${target} recovery key was saved.`,
    );
    // Data left behind by an earlier, interrupted logout (or legacy login)
    // still goes once no saved identities remain for this target.
    await clearLocalData(context, target, true);
    return;
  }
  const summary = formatIdentitySummary(result.identity);
  context.stdout(
    printable(
      result.keyRemoved
        ? `Removed the ${target} recovery key for ${summary} from ${context.keyStore.label}.`
        : `Removed ${summary} from ${target} (no recovery key was found in ${context.keyStore.label}).`,
    ),
  );
  if (result.legacyRemoved) {
    context.stdout(
      `Removed the legacy ${target} recovery key from ${context.keyStore.label}.`,
    );
  }
  if (result.wasActive && result.remainingCount > 0) {
    context.stdout(
      `No active identity for ${target} (${plural(result.remainingCount, "saved identity", "saved identities")}). Run \`tearleads switch <identity> --env ${target}\` to choose one.`,
    );
  }
  // The key goes first: a store another command is using fails this step,
  // and that must not leave the key behind.
  await clearIdentityLocalData(
    context,
    target,
    result.identity.signingFingerprint,
  );
}

export async function whoami(input: CommandInput): Promise<void> {
  // An --api-url origin is no target, so it is named alone.
  const target = input.apiUrl ?? `${input.target} (${apiBaseUrl(input)})`;
  const credential = await requireCredential(input);
  const label =
    credential.kind === "saved" ? credential.identity.label : undefined;
  const lines = await withCredential(
    input,
    credential,
    async ({ sdk, userId }) => [
      `target        ${target}`,
      ...(label ? [`label         ${label}`] : []),
      `user          ${userId}`,
      `fingerprint   ${sdk.identity.signingFingerprint ?? "-"}`,
      `organization  ${sdk.session.organizationId ?? "-"}`,
    ],
  );
  for (const line of lines) input.context.stdout(printable(line));
}
