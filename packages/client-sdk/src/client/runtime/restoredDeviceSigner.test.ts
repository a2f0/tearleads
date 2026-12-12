import { expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { removeUserDevice } from "../session/deviceManagement";
import { InstallDeviceKeyHolder } from "../session/installDevice";
import type { Database } from "./database";
import { createRestoredDeviceSigner } from "./restoredDeviceSigner";

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

/**
 * An enrolled install with a session the host restored: authenticated under
 * a token no key this client holds opened. `rootKeyHeld` says whether the
 * install also holds the identity's root signing key.
 */
async function restoredInstall(options: { rootKeyHeld: boolean }) {
  const user = await createUser();
  const install = await user.install(crypto.randomUUID());
  await install.enroll();
  const rootFingerprint = await toFingerprint(
    user.identity.rootSigningPublicKey,
  );
  const state = {
    boundUserId: user.identity.userId as string | null,
    database: {
      execSql: install.input.execSql,
      id: "db-1",
      status: "ready",
    } as Pick<Database, "execSql" | "id" | "status">,
    identity: {
      signingFingerprint: rootFingerprint as string | null,
      signingKeyPair: options.rootKeyHeld
        ? (install.input.rootSigningKeyPair ?? null)
        : null,
    },
    session: {
      authToken: "restored-token" as string | null,
      isAuthenticated: true,
      userId: user.identity.userId as string | null,
    },
  };
  const deviceKeys = new InstallDeviceKeyHolder();
  const errors: unknown[] = [];
  let lookups = 0;
  const signer = createRestoredDeviceSigner({
    boundUserId: async () => {
      lookups += 1;
      return state.boundUserId;
    },
    // Read through `state`, so a test can swap the database out.
    database: {
      get execSql() {
        return state.database.execSql;
      },
      get id() {
        return state.database.id;
      },
      get status() {
        return state.database.status;
      },
    },
    deviceKeys,
    getIdentity: () => state.identity,
    identityTrustDomain,
    logError: (_message, error) => errors.push(error),
    session: () => state.session,
  });
  return {
    artifactSigner: () =>
      deviceKeys.for({
        authToken: state.session.authToken,
        rootFingerprint: state.identity.signingFingerprint,
      }),
    close: () => user.close(),
    deviceKeys,
    errors,
    install,
    lookups: () => lookups,
    signer,
    state,
    user,
  };
}

test("a restored session on an install with no root signing key signs with its enrolled device key", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    const notified: number[] = [];
    restored.deviceKeys.subscribe(() => notified.push(notified.length));
    expect(restored.artifactSigner()).toBeNull();

    restored.signer.restore();
    await settle();

    const enrollment = await restored.install.held();
    const key = restored.artifactSigner();
    expect(key?.privateKey).toEqual(
      enrollment?.signingKeyPair.signingPrivateKey,
    );
    expect(key?.fingerprint).toBe(
      await toFingerprint(
        enrollment?.signingKeyPair.signingPublicKey ?? new Uint8Array(),
      ),
    );
    // It names the device and the chain state its enrollment verified.
    expect(key?.deviceName).toBe(
      `device:${enrollment?.deviceId}:${enrollment?.checkpoint?.stateHash}`,
    );
    // Whatever cached the absence of a signer reads again.
    expect(notified).toHaveLength(1);
    // The key belongs to that session alone.
    restored.state.session = {
      ...restored.state.session,
      authToken: "another-token",
    };
    expect(restored.artifactSigner()).toBeNull();
    expect(restored.errors).toEqual([]);
  } finally {
    restored.close();
  }
});

test("an install that holds the root signing key keeps signing a restored session with it", async () => {
  const restored = await restoredInstall({ rootKeyHeld: true });
  try {
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).toBeNull();
    expect(restored.lookups()).toBe(0);
  } finally {
    restored.close();
  }
});

test("only a signed-in session with a ready database is given a key", async () => {
  for (const withhold of [
    (state: Awaited<ReturnType<typeof restoredInstall>>["state"]) => {
      state.session = { ...state.session, isAuthenticated: false };
    },
    (state: Awaited<ReturnType<typeof restoredInstall>>["state"]) => {
      state.session = { ...state.session, authToken: null };
    },
    (state: Awaited<ReturnType<typeof restoredInstall>>["state"]) => {
      state.database = { ...state.database, status: "idle" };
    },
  ]) {
    const restored = await restoredInstall({ rootKeyHeld: false });
    try {
      withhold(restored.state);
      restored.signer.restore();
      await settle();
      expect(restored.deviceKeys.for(await sessionOf(restored))).toBeNull();
      expect(restored.lookups()).toBe(0);
    } finally {
      restored.close();
    }
  }
});

/** The restored session's own token, whatever a test did to the live one. */
async function sessionOf(
  restored: Awaited<ReturnType<typeof restoredInstall>>,
) {
  return {
    authToken: "restored-token",
    rootFingerprint: await toFingerprint(
      restored.user.identity.rootSigningPublicKey,
    ),
  };
}

test("an install the trust store binds to another user, or to none, is given no key", async () => {
  for (const boundUserId of [null, crypto.randomUUID()]) {
    const restored = await restoredInstall({ rootKeyHeld: false });
    try {
      restored.state.boundUserId = boundUserId;
      restored.signer.restore();
      await settle();
      expect(restored.artifactSigner()).toBeNull();
    } finally {
      restored.close();
    }
  }
});

test("a removed install is given no key, and is looked up once", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    const enrollment = await restored.install.held();
    await removeUserDevice(
      { ...restored.install.input, isCurrent: () => true },
      enrollment?.deviceId ?? "",
    );
    expect((await restored.install.stored())?.status).toBe("removed");

    restored.signer.restore();
    restored.signer.restore();
    await settle();
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).toBeNull();
    expect(restored.lookups()).toBe(1);
  } finally {
    restored.close();
  }
});

test("a session that ends while its enrollment is read is given no key", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    restored.signer.restore();
    // Signed out before the lookup settles.
    restored.state.session = {
      authToken: null,
      isAuthenticated: false,
      userId: restored.user.identity.userId,
    };
    await settle();
    expect(restored.deviceKeys.for(await sessionOf(restored))).toBeNull();
  } finally {
    restored.close();
  }
});

test("a session met again after a switch away is given its key again", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    const session = await sessionOf(restored);
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).not.toBeNull();

    // Another identity's session takes over, and the holder drops the key.
    const paired = restored.state.session;
    restored.state.session = { ...paired, authToken: "other-token" };
    restored.deviceKeys.keepOnlyFor({
      authToken: "other-token",
      rootFingerprint: "other-root",
    });
    restored.state.identity = {
      ...restored.state.identity,
      signingKeyPair: restored.install.input.rootSigningKeyPair ?? null,
    };
    restored.signer.restore();
    await settle();
    expect(restored.deviceKeys.for(session)).toBeNull();

    // Back on the paired identity, under the very session it had before.
    restored.state.session = paired;
    restored.state.identity = {
      ...restored.state.identity,
      signingKeyPair: null,
    };
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).not.toBeNull();
    expect(restored.lookups()).toBe(2);
  } finally {
    restored.close();
  }
});

test("a lookup that settles after the client was disposed gives no key", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    restored.signer.restore();
    restored.signer.dispose();
    await settle();
    expect(restored.artifactSigner()).toBeNull();

    // The client stays usable: its next change is looked up afresh.
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).not.toBeNull();
  } finally {
    restored.close();
  }
});

test("a sign-in's key is kept over the enrollment's", async () => {
  const restored = await restoredInstall({ rootKeyHeld: false });
  try {
    const session = await sessionOf(restored);
    const signedInKey = {
      deviceName: "device:signed-in",
      fingerprint: "f".repeat(64),
      privateKey: new Uint8Array([7]),
    };
    restored.deviceKeys.adopt(signedInKey, session);
    restored.signer.restore();
    await settle();
    expect(restored.artifactSigner()).toBe(signedInKey);
    expect(restored.lookups()).toBe(0);

    // The holder itself refuses to replace it, and a signed-out session.
    restored.deviceKeys.adoptForRestoredSession(
      { ...signedInKey, fingerprint: "e".repeat(64) },
      session,
    );
    expect(restored.artifactSigner()).toBe(signedInKey);
    const other = new InstallDeviceKeyHolder();
    other.adoptForRestoredSession(signedInKey, { ...session, authToken: null });
    other.adoptForRestoredSession(signedInKey, {
      ...session,
      rootFingerprint: null,
    });
    expect(other.for(session)).toBeNull();
    // A disposed holder takes no key until a scope activates it again.
    other.dispose();
    other.adoptForRestoredSession(signedInKey, session);
    expect(other.for(session)).toBeNull();
  } finally {
    restored.close();
  }
});
