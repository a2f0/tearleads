import type { CommandInput } from "../cliContext";
import {
  displayPrefixLength,
  formatIdentityLine,
  formatIdentitySummary,
} from "../identityIndex";
import { printable } from "../printable";
import { loadIdentityIndex, switchActiveIdentity } from "../savedIdentities";

/** `identities`: list saved identities for the target, marking the active one. */
export async function listIdentities({
  context,
  target,
}: CommandInput): Promise<void> {
  const index = await loadIdentityIndex(context.keyStore, target);
  if (index.identities.length === 0) {
    context.stdout(
      `No saved identities for ${target}. Run \`tearleads login --env ${target}\` to add one.`,
    );
    return;
  }
  const prefixLength = displayPrefixLength(index.identities);
  for (const identity of index.identities) {
    context.stdout(
      printable(
        formatIdentityLine(identity, {
          active: identity.signingFingerprint === index.active,
          prefixLength,
        }),
      ),
    );
  }
}

/** `switch <identity>`: choose which saved identity is active for the target. */
export async function switchIdentity({
  context,
  identity,
  target,
}: CommandInput): Promise<void> {
  if (!identity) {
    throw new Error("switch needs an identity (fingerprint prefix or label).");
  }
  const result = await switchActiveIdentity(
    context.keyStore,
    target,
    identity,
    { dataDir: context.dataDir, waitMs: context.storeWaitMs },
  );
  context.stdout(
    printable(
      result.changed
        ? `Switched active ${target} identity to ${formatIdentitySummary(result.identity)}.`
        : `Active ${target} identity is already ${formatIdentitySummary(result.identity)}.`,
    ),
  );
}
