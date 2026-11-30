import type { CommandInput } from "../cliContext";
import { legalTermsAgreement } from "../legalTerms";
import { plural } from "../plural";
import { printable } from "../printable";
import { normalizeRecoveryKey } from "../recoveryKey";
import { registerAccount } from "../registerAccount";
import {
  assertLabelAvailable,
  formatIdentitySummary,
  loadSavedIdentity,
  removeAllSavedIdentities,
  removeSavedIdentity,
  saveIdentity,
} from "../savedIdentities";
import { type CliSession, type SessionOptions, withSession } from "../session";
import { deriveSigningFingerprint } from "../signingFingerprint";
import type { StoreRequest } from "../storage/openStore";
import { clearIdentityLocalData, clearLocalData } from "./storage";

/** The recovery key and optional saved-identity metadata for a session. */
export interface SessionCredential {
  readonly expectedSigningFingerprint?: string | undefined;
  readonly label?: string | undefined;
  readonly recoveryKey: string;
}

/** The API a command talks to: `--api-url`, or else the target's. */
export function apiBaseUrl(input: CommandInput): string {
  return input.apiUrl ?? input.context.apiBaseUrl(input.target);
}

/** How messages name the API: the target, or the `--api-url` origin. */
export function apiLabel(input: CommandInput): string {
  return input.apiUrl ?? input.target;
}

/** The recovery key a command signs in with, or the "log in first" error. */
export async function requireRecoveryKey({
  context,
  identity,
  keyFromStdin,
  target,
}: CommandInput): Promise<SessionCredential> {
  if (keyFromStdin) {
    return {
      recoveryKey: normalizeRecoveryKey(
        await context.readRecoveryKey("Recovery key: "),
      ),
    };
  }
  const resolved = await loadSavedIdentity(context.keyStore, target, identity);
  return {
    expectedSigningFingerprint: resolved.identity.signingFingerprint,
    label: resolved.identity.label,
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
function commandStore(input: CommandInput): StoreRequest | undefined {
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
  return withRecoveryKey(input, await requireRecoveryKey(input), work, options);
}

/** `withSavedSession` with a credential `requireRecoveryKey` already returned. */
export async function withRecoveryKey<T>(
  input: CommandInput,
  credential: SessionCredential,
  work: (session: CliSession) => Promise<T>,
  { ephemeral, ...options }: SavedSessionOptions = {},
): Promise<T> {
  return withSession(
    {
      apiBaseUrl: apiBaseUrl(input),
      expectedSigningFingerprint: credential.expectedSigningFingerprint,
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
      saveIdentity(context.keyStore, target, {
        label,
        recoveryKey,
        signingFingerprint,
        userId,
      }),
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
      saveIdentity(context.keyStore, target, {
        label,
        recoveryKey,
        signingFingerprint: account.signingFingerprint,
        userId: account.userId,
      }),
  );
  context.stdout(
    printable(
      `Saved identity ${formatIdentitySummary(saved)} in ${context.keyStore.label} as the active ${target} identity.`,
    ),
  );
}

export async function logout({
  context,
  identity,
  logoutAll,
  target,
}: CommandInput): Promise<void> {
  if (logoutAll) {
    const { removedEntries, removedKeys } = await removeAllSavedIdentities(
      context.keyStore,
      target,
    );
    if (removedEntries === 0) {
      context.stdout(`No ${target} recovery keys were saved.`);
    } else if (removedKeys > 0) {
      context.stdout(
        `Removed ${plural(removedKeys, `${target} recovery key`)} from ${context.keyStore.label}.`,
      );
    } else {
      context.stdout(
        `Removed ${plural(removedEntries, `saved ${target} identity`, `saved ${target} identities`)} (no recovery keys were found in ${context.keyStore.label}).`,
      );
    }
    // The keys go first: a store another command is using fails this step,
    // and that must not leave any key behind.
    await clearLocalData(context, target, true);
    return;
  }

  const result = await removeSavedIdentity(context.keyStore, target, identity);
  if (result.status === "none") {
    context.stdout(`No ${target} recovery key was saved.`);
    // Data left behind by an earlier, interrupted logout still goes once no
    // saved identities remain for this target.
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
    true,
  );
}

export async function whoami(input: CommandInput): Promise<void> {
  // An --api-url origin is no target, so it is named alone.
  const target = input.apiUrl ?? `${input.target} (${apiBaseUrl(input)})`;
  const credential = await requireRecoveryKey(input);
  const lines = await withRecoveryKey(
    input,
    credential,
    async ({ sdk, userId }) => [
      `target        ${target}`,
      ...(credential.label ? [`label         ${credential.label}`] : []),
      `user          ${userId}`,
      `fingerprint   ${sdk.identity.signingFingerprint ?? "-"}`,
      `organization  ${sdk.session.organizationId ?? "-"}`,
    ],
  );
  for (const line of lines) input.context.stdout(printable(line));
}
