import type {
  RegisteredSeedAccount,
  SeedAccountHost,
  SeedAccountSession,
} from "@tearleads/app-domain/providers/seed/seedAccountHost";
import {
  isSeedAbortError,
  throwIfSeedAborted,
} from "@tearleads/app-domain/providers/seed/seedSession";
import { PROVISIONED_SYSTEM_CONTAINER_SPECS } from "@tearleads/app-domain/provisionedSystemContainers";
import {
  createDocumentSignerDeviceId,
  createMemoryBlobStore,
  type EngineClient,
  Tearleads,
  type UserDeviceDescriptor,
} from "@tearleads/client-sdk";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
} from "@tearleads/crypto";
import { resolveCanonicalApiOrigin } from "../engine/engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engine/engineRemoteWorkflow";
import { encodeSecretBytesZeroizingCopy } from "./engineSeedRunner";
import { createLiveSeedSession } from "./liveSeedSession";

export interface EngineBrowserSeedAccountsOptions {
  readonly acceptedLegalTermsVersion: string;
  readonly apiBaseUrl: string;
  readonly createEngineClient: () => Promise<EngineClient>;
  readonly detectDeviceDescriptor: () => Promise<UserDeviceDescriptor>;
  readonly identityLinkUrl: string;
  readonly log?: ((message: string) => void) | undefined;
  readonly signal: AbortSignal;
}

function isExpectedUnregisteredLoginRefusal(error: unknown): boolean {
  if (!(error instanceof EngineRemoteWorkflowError)) return false;
  return (
    error.status === 401 ||
    error.status === 404 ||
    error.errorCode === "user_not_found" ||
    error.errorCode === "invalid_credentials"
  );
}

async function openEphemeralSeedEngine(
  options: EngineBrowserSeedAccountsOptions,
  recoveryKey: string,
) {
  const { encapsulationKeyPair, signingKeyPair } =
    generateIdentityKeyPairsFromSeedPhrase(recoveryKey);
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const client = await options.createEngineClient();
  try {
    await client.dispatch({ method: "migrateSchema" });
    const apiOrigin =
      resolveCanonicalApiOrigin(options.apiBaseUrl) ?? options.apiBaseUrl;
    await client.dispatch({
      config: {
        apiOrigin,
        deviceId: createDocumentSignerDeviceId(signingFingerprint),
        userId: `seed-${signingFingerprint.slice(0, 12)}`,
      },
      initialCrawl: false,
      method: "syncStart",
    });
    return { client, encapsulationKeyPair, signingFingerprint, signingKeyPair };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

async function loginSeedAccountWithEngine(
  options: EngineBrowserSeedAccountsOptions,
  recoveryKey: string,
): Promise<{
  readonly authToken: string;
  readonly client: EngineClient;
  readonly encapsulationKeyPair: ReturnType<
    typeof generateIdentityKeyPairsFromSeedPhrase
  >["encapsulationKeyPair"];
  readonly organizationId: string | null;
  readonly rootContainerId: string | null;
  readonly signingKeyPair: ReturnType<
    typeof generateIdentityKeyPairsFromSeedPhrase
  >["signingKeyPair"];
  readonly userId: string;
} | null> {
  const opened = await openEphemeralSeedEngine(options, recoveryKey);
  try {
    const claimToken = generateEngineClaimToken();
    const loginData = await runEngineRemoteAuthWorkflow(
      opened.client,
      {
        claimToken,
        installSession: true,
        operation: "login",
        signingPublicKeyBase64: encodeSecretBytesZeroizingCopy(
          opened.signingKeyPair.signingPublicKey,
        ),
        signingSecretKeyBase64: encodeSecretBytesZeroizingCopy(
          opened.signingKeyPair.signingPrivateKey,
        ),
        useEnrolledDeviceKey: false,
      },
      { signal: options.signal },
    );
    const userId = readNonEmptyString(readRecordField(loginData, "userId"));
    const authToken = readNonEmptyString(readRecordField(loginData, "token"));
    if (!userId || !authToken) {
      await logoutAndCloseSeedClient(opened.client);
      return null;
    }
    return {
      authToken,
      client: opened.client,
      encapsulationKeyPair: opened.encapsulationKeyPair,
      organizationId: readNonEmptyString(
        readRecordField(loginData, "defaultOrganizationId"),
      ),
      rootContainerId: readNonEmptyString(
        readRecordField(loginData, "rootContainerId"),
      ),
      signingKeyPair: opened.signingKeyPair,
      userId,
    };
  } catch (error) {
    if (options.signal.aborted || isSeedAbortError(error)) {
      await logoutAndCloseSeedClient(opened.client);
      throw error;
    }
    await opened.client.close().catch(() => undefined);
    if (!isExpectedUnregisteredLoginRefusal(error)) {
      throw error;
    }
    return null;
  }
}

async function registerSeedAccountWithEngine(
  options: EngineBrowserSeedAccountsOptions,
  recoveryKey: string,
): Promise<void> {
  throwIfSeedAborted(options.signal);
  const opened = await openEphemeralSeedEngine(options, recoveryKey);
  try {
    const descriptor = await options.detectDeviceDescriptor();
    await runEngineRemoteAuthWorkflow(
      opened.client,
      {
        acceptedLegalTermsVersion: options.acceptedLegalTermsVersion,
        deviceDescriptor: {
          ...(descriptor.os ? { os: descriptor.os } : {}),
          platform: descriptor.platform,
        },
        operation: "register",
        rootKeys: {
          recoveryPublicKeyBase64: encodeSecretBytesZeroizingCopy(
            opened.encapsulationKeyPair.publicKey,
          ),
          recoverySecretKeyBase64: encodeSecretBytesZeroizingCopy(
            opened.encapsulationKeyPair.secretKey,
          ),
          signingPublicKeyBase64: encodeSecretBytesZeroizingCopy(
            opened.signingKeyPair.signingPublicKey,
          ),
          signingSecretKeyBase64: encodeSecretBytesZeroizingCopy(
            opened.signingKeyPair.signingPrivateKey,
          ),
        },
        systemContainers: PROVISIONED_SYSTEM_CONTAINER_SPECS.map((spec) => ({
          ...(spec.icon ? { icon: spec.icon } : {}),
          name: spec.name,
          slotNamespace: spec.slotNamespace,
        })),
      },
      { signal: options.signal },
    );
  } finally {
    await opened.client.close().catch(() => undefined);
  }
}

async function logoutAndCloseSeedClient(client: EngineClient): Promise<void> {
  try {
    await runEngineRemoteAuthWorkflow(client, {
      operation: "logout",
    }).catch(() => undefined);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/**
 * Ephemeral in-memory Rust `EngineClient` host for derived multi-account
 * browser seeding in `"rust-engine"` mode.
 */
export function createEngineBrowserSeedAccounts(
  options: EngineBrowserSeedAccountsOptions,
): SeedAccountHost {
  const withSession = async <T>(
    recoveryKey: string,
    work: (session: SeedAccountSession) => Promise<T>,
  ): Promise<T> => {
    throwIfSeedAborted(options.signal);
    const signedIn = await loginSeedAccountWithEngine(options, recoveryKey);
    if (!signedIn) {
      throwIfSeedAborted(options.signal);
      throw new Error("The API refused to sign in a seed account.");
    }
    if (options.signal.aborted) {
      await logoutAndCloseSeedClient(signedIn.client);
      throwIfSeedAborted(options.signal);
    }
    const sdk = new Tearleads({
      apiBaseUrl: options.apiBaseUrl,
      automaticSessionRenewal: false,
      blobStoreFactory: () => createMemoryBlobStore(),
      identityProvisioning: "manual",
      requestSignal: options.signal,
    });
    let loggedOut = false;
    try {
      await sdk.identity.setKeyPairs({
        encapsulationKeyPair: signedIn.encapsulationKeyPair,
        seedPhrase: recoveryKey,
        signingKeyPair: signedIn.signingKeyPair,
      });
      sdk.session.setContext({
        authToken: signedIn.authToken,
        containerId: signedIn.rootContainerId,
        defaultOrganizationId: signedIn.organizationId,
        isAuthenticated: true,
        organizationId: signedIn.organizationId,
        userId: signedIn.userId,
      });
      const session = createLiveSeedSession({
        log: options.log,
        sdk,
        signal: options.signal,
      });
      const result = await work({ ...session, userId: signedIn.userId });
      loggedOut = true;
      await runEngineRemoteAuthWorkflow(signedIn.client, {
        operation: "logout",
      }).catch(() => undefined);
      return result;
    } finally {
      if (!loggedOut) {
        await runEngineRemoteAuthWorkflow(signedIn.client, {
          operation: "logout",
        }).catch(() => undefined);
      }
      sdk.dispose();
      await signedIn.client.close().catch(() => undefined);
    }
  };

  return {
    identityLinkUrl: options.identityLinkUrl,
    async registerAccount(recoveryKey): Promise<RegisteredSeedAccount> {
      const existing = await loginSeedAccountWithEngine(options, recoveryKey);
      if (existing) {
        await logoutAndCloseSeedClient(existing.client);
        if (!existing.organizationId) {
          throw new Error(
            "The API did not return a seed account's organization.",
          );
        }
        return {
          created: false,
          organizationId: existing.organizationId,
          userId: existing.userId,
        };
      }
      await registerSeedAccountWithEngine(options, recoveryKey);
      const created = await loginSeedAccountWithEngine(options, recoveryKey);
      if (!created) {
        throw new Error("The API did not register a seed account.");
      }
      await logoutAndCloseSeedClient(created.client);
      if (!created.organizationId) {
        throw new Error(
          "The API did not return a seed account's organization.",
        );
      }
      return {
        created: true,
        organizationId: created.organizationId,
        userId: created.userId,
      };
    },
    withSession,
  };
}
