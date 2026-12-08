import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import { createMemoryBlobStore, Tearleads } from "@tearleads/client-sdk";
import { cliDeviceDescriptor } from "./cliDeviceDescriptor";
import type { LegalTermsAgreement } from "./legalTerms";
import { openLocalDatabase } from "./localDatabase";
import { type CliSession, LoginRefusedError, withSession } from "./session";
import { disabledTracer, type Tracer } from "./trace";

export interface RegisteredAccount {
  /** False when the key's account already existed and nothing was created. */
  readonly created: boolean;
  readonly organizationId: string;
  readonly rootContainerId: string;
  readonly signingFingerprint: string;
  readonly userId: string;
}

interface RegisterInput {
  /** Asked only when the key has no account yet and one is created. */
  readonly agreeToLegalTerms: LegalTermsAgreement;
  readonly apiBaseUrl: string;
  readonly recoveryKey: string;
  readonly tracer?: Tracer | undefined;
}

async function readAccount({ sdk, userId }: CliSession) {
  const { organizationId } = sdk.session;
  const { rootContainerId } = sdk.runtime.input().auth;
  const { signingFingerprint } = sdk.identity;
  if (!organizationId || !rootContainerId) {
    throw new Error("The API did not return the account's organization.");
  }
  if (!signingFingerprint) {
    throw new Error("The signed-in session has no signing fingerprint.");
  }
  return { organizationId, rootContainerId, signingFingerprint, userId };
}

/**
 * Registers the key's identity with a fresh local root, as a new app install
 * does: the organization is born with the app's Trash, which the app expects
 * and never creates itself at sign-in. Registration answers with a login
 * challenge but issues no session, so nothing here needs revoking.
 */
async function createAccount(input: RegisterInput): Promise<void> {
  const acceptedLegalTermsVersion = await input.agreeToLegalTerms();
  const tracer = input.tracer ?? disabledTracer;
  const database = await openLocalDatabase();
  const sdk = new Tearleads({
    apiBaseUrl: input.apiBaseUrl,
    blobStoreFactory: () => createMemoryBlobStore(),
    database: { client: database.client, id: crypto.randomUUID() },
    identityProvisioning: "manual",
    logger: {
      log: (message) => tracer.event(`sdk: ${message}`),
      logError: (message) => tracer.event(`sdk error: ${String(message)}`),
    },
    provisionedSystemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS,
  });
  try {
    await tracer.span("derive keys from recovery key", () =>
      sdk.identity.importSeedPhrase(input.recoveryKey),
    );
    await sdk.session.bootstrapLocalRootContainer();
    const registered = await tracer.span("register", () =>
      sdk.session.registerIdentity({
        acceptedLegalTermsVersion,
        deviceDescriptor: cliDeviceDescriptor(),
      }),
    );
    if (!registered || "status" in registered) {
      throw new Error("The API did not register this recovery key.");
    }
  } finally {
    sdk.dispose();
    database.close();
  }
}

/**
 * Creates the account a recovery key derives unless the API already knows it,
 * then reads the account back from a signed-in session. Both sign-ins go
 * through `withSession`, which revokes what it opened on every path.
 */
export async function registerAccount(
  input: RegisterInput,
): Promise<RegisteredAccount> {
  try {
    return { created: false, ...(await withSession(input, readAccount)) };
  } catch (error) {
    if (!(error instanceof LoginRefusedError)) throw error;
  }
  await createAccount(input);
  return { created: true, ...(await withSession(input, readAccount)) };
}
