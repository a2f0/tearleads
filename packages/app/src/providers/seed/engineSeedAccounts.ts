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
import { bytesToBase64 } from "@tearleads/encoding";
import { resolveCanonicalApiOrigin } from "../engine/engineLiveSyncCredentials";
import {
  generateEngineClaimToken,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteAuthWorkflow,
} from "../engine/engineRemoteWorkflow";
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

function encodeZeroizedCopy(bytes: Uint8Array): string {
  const copy = bytes.slice();
  try {
    return bytesToBase64(copy);
  } finally {
    copy.fill(0);
  }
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

function isExpectedUnregisteredLoginRefusal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  return (
    /\bHTTP\s+(?:401|404)\b/i.test(msg) ||
    /\b(?:401|404)\b/.test(msg) ||
    /not\s+found|unregistered|unknown\s+user|invalid\s+credentials|authentication\s+failed|user_not_found/i.test(
      msg,
    )
  );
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
        signingPublicKeyBase64: encodeZeroizedCopy(
          opened.signingKeyPair.signingPublicKey,
        ),
        signingSecretKeyBase64: encodeZeroizedCopy(
          opened.signingKeyPair.signingPrivateKey,
        ),
        useEnrolledDeviceKey: false,
      },
      { signal: options.signal },
    );
    const userId = readNonEmptyString(readRecordField(loginData, "userId"));
    const authToken = readNonEmptyString(readRecordField(loginData, "token"));
    if (!userId || !authToken) {
      await opened.client.close().catch(() => undefined);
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
    await opened.client.close().catch(() => undefined);
    if (
      options.signal.aborted ||
      isSeedAbortError(error) ||
      !isExpectedUnregisteredLoginRefusal(error)
    ) {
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
          recoveryPublicKeyBase64: encodeZeroizedCopy(
            opened.encapsulationKeyPair.publicKey,
          ),
          recoverySecretKeyBase64: encodeZeroizedCopy(
            opened.encapsulationKeyPair.secretKey,
          ),
          signingPublicKeyBase64: encodeZeroizedCopy(
            opened.signingKeyPair.signingPublicKey,
          ),
          signingSecretKeyBase64: encodeZeroizedCopy(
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
    throwIfSeedAborted(options.signal);
    if (!signedIn) {
      throw new Error("The API refused to sign in a seed account.");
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
      });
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
        try {
          await runEngineRemoteAuthWorkflow(existing.client, {
            operation: "logout",
          }).catch(() => undefined);
        } finally {
          await existing.client.close().catch(() => undefined);
        }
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
      if (!created?.organizationId) {
        throw new Error("The API did not register a seed account.");
      }
      try {
        await runEngineRemoteAuthWorkflow(created.client, {
          operation: "logout",
        }).catch(() => undefined);
      } finally {
        await created.client.close().catch(() => undefined);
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
