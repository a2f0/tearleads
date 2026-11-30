import type { CommandInput } from "../cliContext";
import { legalTermsAgreement } from "../legalTerms";
import { printable } from "../printable";
import { normalizeRecoveryKey } from "../recoveryKey";
import { registerAccount } from "../registerAccount";
import { type CliSession, type SessionOptions, withSession } from "../session";
import type { StoreRequest } from "../storage/openStore";
import { clearLocalData } from "./storage";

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
  keyFromStdin,
  target,
}: CommandInput): Promise<string> {
  if (keyFromStdin)
    return normalizeRecoveryKey(
      await context.readRecoveryKey("Recovery key: "),
    );
  const recoveryKey = await context.keyStore.read(target);
  if (!recoveryKey) {
    throw new Error(
      `Not signed in to ${target}. Run \`tearleads login --env ${target}\` first.`,
    );
  }
  return recoveryKey;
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
 * Runs `work` signed in with the target's saved recovery key, or with
 * `--key-stdin` a one-time key read for this command.
 */
export async function withSavedSession<T>(
  input: CommandInput,
  work: (session: CliSession) => Promise<T>,
  options: SavedSessionOptions = {},
): Promise<T> {
  return withRecoveryKey(input, await requireRecoveryKey(input), work, options);
}

/** `withSavedSession` with a key `requireRecoveryKey` already returned. */
export async function withRecoveryKey<T>(
  input: CommandInput,
  recoveryKey: string,
  work: (session: CliSession) => Promise<T>,
  { ephemeral, ...options }: SavedSessionOptions = {},
): Promise<T> {
  return withSession(
    {
      apiBaseUrl: apiBaseUrl(input),
      registerShutdown: input.context.registerShutdown,
      recoveryKey,
      ...options,
      store: ephemeral ? undefined : commandStore(input),
      tracer: input.tracer,
    },
    work,
  );
}

export async function login(input: CommandInput): Promise<void> {
  const { context, target, tracer } = input;
  const recoveryKey = normalizeRecoveryKey(
    await context.readRecoveryKey("Recovery key: "),
  );
  // Prove the key signs in before keeping it.
  const userId = await withSession(
    { apiBaseUrl: context.apiBaseUrl(target), recoveryKey, tracer },
    async (session) => session.userId,
  );
  await tracer.span(`save recovery key in ${context.keyStore.label}`, () =>
    context.keyStore.save(target, recoveryKey),
  );
  context.stdout(printable(`Signed in to ${target} as ${userId}.`));
  context.stdout(`The recovery key is saved in ${context.keyStore.label}.`);
}

export async function register(input: CommandInput): Promise<void> {
  const { context, keyFromStdin, target, tracer } = input;
  const recoveryKey = normalizeRecoveryKey(
    await context.readRecoveryKey("Recovery key: "),
  );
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
  await tracer.span(`save recovery key in ${context.keyStore.label}`, () =>
    context.keyStore.save(target, recoveryKey),
  );
  context.stdout(`The recovery key is saved in ${context.keyStore.label}.`);
}

export async function logout({ context, target }: CommandInput): Promise<void> {
  const removed = await context.keyStore.remove(target);
  context.stdout(
    removed
      ? `Removed the ${target} recovery key from ${context.keyStore.label}.`
      : `No ${target} recovery key was saved.`,
  );
  // The key goes first: a store another command is using fails this step,
  // and that must not leave the key behind.
  await clearLocalData(context, target, true);
}

export async function whoami(input: CommandInput): Promise<void> {
  // An --api-url origin is no target, so it is named alone.
  const target = input.apiUrl ?? `${input.target} (${apiBaseUrl(input)})`;
  const lines = await withSavedSession(input, async ({ sdk, userId }) => [
    `target        ${target}`,
    `user          ${userId}`,
    `fingerprint   ${sdk.identity.signingFingerprint ?? "-"}`,
    `organization  ${sdk.session.organizationId ?? "-"}`,
  ]);
  for (const line of lines) input.context.stdout(printable(line));
}
