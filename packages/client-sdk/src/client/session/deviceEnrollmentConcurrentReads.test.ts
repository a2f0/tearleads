import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import {
  ChainServer,
  createUser,
  failure,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  type DeviceEnrollmentInput,
  enrollUserDevice,
} from "./deviceEnrollment";

type User = Awaited<ReturnType<typeof createUser>>;
type Api = DeviceEnrollmentInput["api"];

/** The head a sign-in's response would report for the user's chain. */
function signInHead(user: User): DeviceEnrollmentInput["signInHead"] {
  const progress = user.server.progress;
  if (!progress) return undefined;
  return {
    stateHash: progress.stateHashes.at(-1) ?? "",
    userId: progress.userId,
    version: progress.head.version,
  };
}

/** `api` with each read recorded as it starts and as it is answered. */
function recording(api: Api) {
  const events: string[] = [];
  let inFlight = 0;
  let peak = 0;
  const track = async <T>(name: string, read: () => Promise<T>): Promise<T> => {
    events.push(`${name} sent`);
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      return await read();
    } finally {
      inFlight -= 1;
      events.push(`${name} answered`);
    }
  };
  const recorded: Api = {
    ...api,
    getUserDeviceChainResult: (...args) =>
      track("chain", () => api.getUserDeviceChainResult(...args)),
    getUserDeviceKeysResult: (...args) =>
      track("keys", () => api.getUserDeviceKeysResult(...args)),
  };
  return { api: recorded, events, peak: () => peak };
}

test("a new install reads the chain and the head's keys together", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("together-a");
    const phone = await user.install("together-b");
    await laptop.enroll();
    const keysSent = Promise.withResolvers<void>();
    const reads = recording({
      ...user.server.api,
      // The chain is answered only once the keys have been asked for, so a
      // reader that waits for the chain before asking never gets it.
      getUserDeviceChainResult: async (...args) => {
        await keysSent.promise;
        return user.server.api.getUserDeviceChainResult(...args);
      },
      getUserDeviceKeysResult: (...args) => {
        keysSent.resolve();
        return user.server.api.getUserDeviceKeysResult(...args);
      },
    });

    const outcome = await enrollUserDevice({
      ...phone.input,
      api: reads.api,
      signInHead: signInHead(user),
      timeoutMs: 2_000,
    });

    expect(outcome).toMatchObject({ status: "enrolled" });
    expect(reads.peak()).toBe(2);
    expect(reads.events.slice(0, 2).sort()).toEqual([
      "chain sent",
      "keys sent",
    ]);
    expect(user.server.progress?.head.version).toBe(2);
    expect((await phone.held())?.keyEpochSecrets).toEqual(
      (await laptop.held())?.keyEpochSecrets ?? [],
    );
  } finally {
    user.close();
  }
});

test("only an install with a chain to join asks for keys early", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("early-a");
    const phone = await user.install("early-b");
    // Genesis: no chain, so no envelopes to read.
    const genesis = recording(user.server.api);
    await enrollUserDevice({ ...laptop.input, api: genesis.api });
    expect(genesis.events).toEqual(["chain sent", "chain answered"]);

    // An enrolled install whose head moved may have been removed, and then
    // reads no keys: it asks for them only once the chain names it.
    await enrollUserDevice({ ...phone.input, signInHead: signInHead(user) });
    const moved = recording(user.server.api);
    const outcome = await enrollUserDevice({
      ...laptop.input,
      api: moved.api,
      signInHead: signInHead(user),
    });
    expect(outcome).toMatchObject({ status: "enrolled" });
    expect(moved.peak()).toBe(1);
    expect(moved.events.at(-2)).toBe("keys sent");
  } finally {
    user.close();
  }
});

test("a head that moved between the two reads is read again", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("between-a");
    const tablet = await user.install("between-b");
    const phone = await user.install("between-c");
    await laptop.enroll();
    const reported = signInHead(user);
    let chainReads = 0;
    const reads = recording({
      ...user.server.api,
      // The keys are answered at version 1; the tablet's commit lands before
      // the chain is, so the chain reaches version 2.
      getUserDeviceChainResult: async (...args) => {
        chainReads += 1;
        if (chainReads === 1) await tablet.enroll();
        return user.server.api.getUserDeviceChainResult(...args);
      },
    });

    const outcome = await enrollUserDevice({
      ...phone.input,
      api: reads.api,
      signInHead: reported,
    });

    expect(outcome).toMatchObject({ status: "enrolled" });
    // The first pair disagreed on the head, so both were read once more.
    const sent = (name: string) =>
      reads.events.filter((event) => event === `${name} sent`).length;
    expect({ chain: sent("chain"), keys: sent("keys") }).toEqual({
      chain: 2,
      keys: 2,
    });
    expect(user.server.progress?.head.version).toBe(3);
    expect((await phone.held())?.checkpoint).toMatchObject({ version: 3 });
    expect((await phone.held())?.keyEpochSecrets).toEqual(
      (await laptop.held())?.keyEpochSecrets ?? [],
    );
  } finally {
    user.close();
  }
});

test("keys asked for early are judged only after the chain", async () => {
  const user = await createUser();
  const other = await createUser();
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", record);
  try {
    const laptop = await user.install("judged-a");
    const phone = await user.install("judged-b");
    await laptop.enroll();
    await (await other.install("judged-other")).enroll();
    const keysDown: Api["getUserDeviceKeysResult"] = async () => {
      throw new Error("the keys read failed");
    };

    // The chain is unreachable: that is the outcome, whatever the keys did.
    const unreachable = await enrollUserDevice({
      ...phone.input,
      api: {
        ...user.server.api,
        getUserDeviceChainResult: async () => failure(503),
        getUserDeviceKeysResult: keysDown,
      },
      signInHead: signInHead(user),
    });
    expect(unreachable).toEqual({
      status: "unavailable",
      reason: "refused 503",
    });

    // A chain that fails verification is refused before the keys are read.
    const forged = new ChainServer(other.identity);
    forged.bundles.push(...other.server.bundles);
    forged.progress = other.server.progress;
    const refused = await enrollUserDevice({
      ...phone.input,
      api: {
        ...user.server.api,
        getUserDeviceChainResult: forged.api.getUserDeviceChainResult,
        getUserDeviceKeysResult: keysDown,
      },
      signInHead: signInHead(user),
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(KeyingVerificationError);

    // A verified chain whose keys could not be read is still unavailable.
    const keyless = await enrollUserDevice({
      ...phone.input,
      api: {
        ...user.server.api,
        getUserDeviceKeysResult: async () => failure(503),
      },
      signInHead: signInHead(user),
    });
    expect(keyless).toEqual({ status: "unavailable", reason: "refused 503" });
    expect(await phone.stored()).toBeNull();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", record);
    user.close();
    other.close();
  }
});
