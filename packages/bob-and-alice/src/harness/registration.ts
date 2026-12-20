import { LEGAL_TERMS_VERSION, type Tearleads } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";

/** Registers the identity an install holds and signs in, or returns false. */
export async function registerHeldIdentity({
  session,
}: Tearleads): Promise<boolean> {
  await session.bootstrapLocalRootContainer();
  const registered = await session.registerIdentity({
    acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
  });
  return (
    !!registered &&
    !("status" in registered) &&
    (await session.login(registered.challenge))
  );
}

/** Registers a blank install's account by the seed phrase that it returns. */
export async function registerSeedIdentity(
  sdk: Tearleads,
  entropyByte: number,
): Promise<string> {
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(entropyByte),
  );
  await sdk.identity.importSeedPhrase(seedPhrase);
  if (!(await registerHeldIdentity(sdk))) {
    throw new Error("Failed to register seed-backed account");
  }
  return seedPhrase;
}
