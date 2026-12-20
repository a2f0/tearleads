import { afterEach, describe, expect, test } from "bun:test";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { until } from "../harness/until";
import { type Folder, type User, World } from "../harness/world";

// Nobody signs the answer to a sign-in. A dishonest server works with Bob, who
// shares a folder with Alice, and names that folder as her root. Her new notes
// must stay out of it, whichever way the session was obtained.

const TIMEOUT_MS = 240_000;
const SYSTEM_SLOT = `sys_v1_${"a".repeat(43)}` as ContainerSystemSlot;
const isSignIn = ({ path }: { path: string }) => path.endsWith("/auth/verify");

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

interface Setup {
  readonly bobs: Device;
  readonly laptop: Device;
  readonly ownRoot: string;
  readonly shared: Folder;
}

function firstDevice(user: User): Device {
  const [device] = user.devices;
  if (!device) throw new Error("expected a registered device");
  return device;
}

/** Alice works in her own organization; Bob shares one folder with her. */
async function shareFolderWithAlice(
  access: "admin" | "write" = "write",
): Promise<Setup> {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const laptop = firstDevice(alice);
  const ownRoot = laptop.rootContainerId;
  const ownOrganization = laptop.organizationId;
  await world.addToOrganization(bob, alice);
  const shared = await world.createFolder(bob, world.root(bob), "Shared");
  await world.shareWithUser(bob, shared, alice);
  if (access === "admin") {
    const tree = await firstDevice(bob).tree();
    expect(await tree.shareWithUser(shared.id, alice.userId, access)).toBe(
      true,
    );
    await firstDevice(bob).idle();
  }
  laptop.enterOrganization(ownOrganization);
  await laptop.holdFolder(shared.id);
  await laptop.idle();
  expect(documentContainerId(laptop)).toBe(ownRoot);
  return { bobs: firstDevice(bob), laptop, ownRoot, shared };
}

function nameAsRoot({ laptop, shared }: Setup): void {
  laptop.transport.rewriteResponses(isSignIn, (body) => ({
    ...(body as object),
    rootContainerId: shared.id,
  }));
}

/** The folder the app puts a new note into. */
function documentContainerId(device: Device): string | null {
  const { state } = device.sdk.containerContents.workflowRuntime();
  return state.documentContainerId ?? null;
}

async function expectPrivateNote(setup: Setup, text: string): Promise<void> {
  const { bobs, laptop, ownRoot, shared } = setup;
  expect(documentContainerId(laptop)).toBe(ownRoot);
  const note = laptop.sdk.documents.open({
    containerId: documentContainerId(laptop),
    localId: crypto.randomUUID(),
  });
  await note.setText(text);
  await laptop.idle();
  const { documentId } = note.getSnapshot();
  if (!documentId) throw new Error("expected the note to be uploaded");
  await expect(
    readText(bobs, { containerIds: [shared.id], documentId }),
  ).rejects.toThrow();
}

async function rootIncidents(device: Device) {
  const listed = await device.engine.dispatch({
    method: "listSecurityIncidents",
  });
  if (listed.kind !== "securityIncidents") throw new Error(listed.kind);
  return listed.incidents.filter(
    (incident) => incident.operation === "session.root.acknowledge",
  );
}

describe("a server that names a shared folder as the root", () => {
  test(
    "keeps new notes private after sign-ins and renewals by the host",
    async () => {
      const setup = await shareFolderWithAlice();
      nameAsRoot(setup);
      const { session } = setup.laptop.sdk;
      expect(await session.login()).toBe(true);
      await expectPrivateNote(setup, "after a sign-in");
      expect(await session.renewExpired()).toBe(true);
      await expectPrivateNote(setup, "after a renewal");

      const incidents = await rootIncidents(setup.laptop);
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.objectId).toBe(setup.shared.id);
      expect(incidents[0]?.occurrenceCount).toBe(1);
    },
    TIMEOUT_MS,
  );

  test(
    "keeps new notes private after a renewal no user asked for",
    async () => {
      const setup = await shareFolderWithAlice();
      nameAsRoot(setup);
      const { laptop } = setup;
      const before = laptop.sdk.session.authToken;
      let refusals = 1;
      laptop.transport.overrideResponses(
        ({ path }) => !path.includes("/auth/"),
        () =>
          refusals-- > 0
            ? Response.json(
                {
                  code: "session_refresh_required",
                  error: "Session refresh required",
                },
                { status: 401 },
              )
            : null,
      );
      await (await laptop.tree()).refresh().catch(() => false);
      await until(
        () => laptop.sdk.session.authToken !== before,
        "the engine to renew the session",
        30_000,
      );
      await expectPrivateNote(setup, "after the engine's own renewal");
    },
    TIMEOUT_MS,
  );

  // With write access alone the upload of a system folder fails anyway. An
  // administrator's goes through, and others would read what is in it.
  for (const access of ["write", "admin"] as const) {
    test(
      `makes no system folder in it, shared with ${access} access`,
      async () => {
        const setup = await shareFolderWithAlice(access);
        nameAsRoot(setup);
        const { laptop, ownRoot } = setup;
        expect(await laptop.sdk.session.login()).toBe(true);
        const tree = await laptop.tree();
        tree.updateRuntime(laptop.sdk.containerContents.workflowRuntime());
        const folder = await tree.ensureSystemContainer(
          SYSTEM_SLOT,
          "Contacts",
        );
        expect(folder?.parentId).toBe(ownRoot);
      },
      TIMEOUT_MS,
    );
  }
});

test(
  "an honest renewal leaves the user in the organization they work in",
  async () => {
    const { bobs, laptop } = await shareFolderWithAlice();
    laptop.enterOrganization(bobs.organizationId);
    await until(
      () => documentContainerId(laptop) === bobs.rootContainerId,
      "the root of Bob's organization to be verified",
      30_000,
    );
    expect(await laptop.sdk.session.renewExpired()).toBe(true);
    const { session } = laptop.sdk;
    expect(session.organizationId).toBe(bobs.organizationId);
    expect(session.containerId).toBe(bobs.rootContainerId);
    expect(documentContainerId(laptop)).toBe(bobs.rootContainerId);
  },
  TIMEOUT_MS,
);
