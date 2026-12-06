import { afterEach, expect, test } from "bun:test";
import {
  attachAndBind,
  readAttachmentText,
} from "@tearleads/bob-and-alice/harness/attachments";
import {
  readDocument,
  readText,
} from "@tearleads/bob-and-alice/harness/documentReads";
import { World } from "@tearleads/bob-and-alice/harness/world";
import { selectValue } from "../harness/databaseSnapshot";
import { incidentCodes, sharedFolder } from "../harness/sharedFolder";
import { overwriteEveryBlob } from "../harness/storageLoss";
import {
  injectForgedGrant,
  tamperNewestPrincipalState,
  tamperNewestUserDeviceState,
} from "../harness/tampering";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Server-side ransomware overwrites every object in the blob store in place.
// - When only R2 objects are overwritten (Postgres `blobs` intact), a fresh
//   install rejects the corrupted transfer at the byte-length/SHA-256 check
//   with no security incident and converges without a restart once repaired.
// - When a full backend compromise ALSO rewrites `public.blobs.byte_length`
//   and `sha256` to match the ransomware payload, the fresh install catches
//   the forgery at signed blob verification, records a typed security
//   incident, and still converges without a restart once both stores are
//   repaired.
test("a fresh install refuses ransomware-overwritten blob bytes and converges once the object store is repaired", async () => {
  world = await World.create();
  const { alice, bob, document, aliceDevice, bobDevice } =
    await sharedFolder(world);
  const ref = world.documentRef(document);
  const store = await readDocument(aliceDevice, ref);
  if (!store) throw aliceDevice.failure("cannot open document");
  await attachAndBind(
    aliceDevice,
    store,
    document.documentId,
    "report.txt",
    "original report bytes",
  );
  expect(
    await readAttachmentText(bobDevice, world, document, "report.txt"),
  ).toBe("original report bytes");

  // Phase 1: R2-only overwrite (Postgres `blobs` row untouched).
  const r2Only = await overwriteEveryBlob({ rewriteMetadata: false });
  expect(r2Only.count).toBeGreaterThan(0);

  expect(
    await readAttachmentText(bobDevice, world, document, "report.txt"),
  ).toBe("original report bytes");
  const freshR2 = await world.newDevice(bob);
  await expect(
    readAttachmentText(freshR2, world, document, "report.txt", 3_000),
  ).rejects.toThrow("attachment report.txt to hydrate");
  expect(incidentCodes(freshR2)).toEqual([]);

  await world.editDocument(alice, document, "seed\nwhile r2 ransomed\n");
  expect(await readText(freshR2, ref)).toBe("seed\nwhile r2 ransomed\n");

  await r2Only.repair();
  expect(await readAttachmentText(freshR2, world, document, "report.txt")).toBe(
    "original report bytes",
  );

  // Phase 2: coordinated R2 + Postgres `blobs` rewrite matching a tampered
  // envelope's length and SHA-256. The bytes pass transfer checks and fail
  // closed at signed write-header verification with a typed security incident.
  const fullBackend = await overwriteEveryBlob({
    mode: "flip-ciphertext",
    rewriteMetadata: true,
  });
  expect(fullBackend.count).toBeGreaterThan(0);

  const freshFull = await world.newDevice(bob);
  await expect(
    readAttachmentText(freshFull, world, document, "report.txt", 3_000),
  ).rejects.toThrow("attachment report.txt to hydrate");
  expect(incidentCodes(freshFull)).toContain(
    "hash_mismatch hydrate_attachment",
  );

  await fullBackend.repair();
  expect(
    await readAttachmentText(freshFull, world, document, "report.txt"),
  ).toBe("original report bytes");
  expect(incidentCodes(freshFull)).toContain(
    "hash_mismatch hydrate_attachment",
  );
  expect(incidentCodes(aliceDevice)).toEqual([]);
  expect(incidentCodes(bobDevice)).toEqual([]);
}, 180_000);

// A compromised database tampers with a group's newest signed principal policy
// state below the API. The honest API itself catches the corrupted stored
// policy before serving it (`409 Principal policy failed integrity
// verification` on the parent lane), so a fresh install cannot open the
// group-shared document; once the row is repaired, it converges without a
// restart.
test("a fresh install is blocked by a tampered principal policy state and converges once repaired", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  await world.addToOrganization(alice, bob);
  const group = await world.createGroup(alice, "Team");
  await world.addToGroup(alice, group, bob);
  const folder = await world.createFolder(alice, world.root(alice), "TeamDocs");
  const document = await world.createDocument(alice, folder, "team secret\n");
  await world.shareWithGroup(alice, folder, group, "write");
  const ref = world.documentRef(document);
  const bobDevice = bob.devices[0];
  if (!bobDevice) throw new Error("Expected Bob's device");
  expect(await readText(bobDevice, ref)).toBe("team secret\n");

  const repair = await tamperNewestPrincipalState(group.id);
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, ref)).toBeNull();
  expect(
    fresh.transport.history.some(
      ({ path, responseBody }) =>
        path === "/containers/parent-lanes/query" &&
        JSON.stringify(responseBody ?? null).includes(
          "Principal policy failed integrity verification",
        ),
    ),
  ).toBe(true);
  expect(incidentCodes(fresh)).toEqual([]);

  await repair();
  expect(await readText(fresh, ref)).toBe("team secret\n");
  expect(incidentCodes(fresh)).toEqual([]);
}, 180_000);

// A compromised database tampers with Alice's newest signed user device-chain
// state below the API. A fresh install of Bob that verifies Alice's
// device-signed update rejects the tampered chain with `invalid_shape` on its
// security-incident ledger; once repaired, it converges without a restart.
test("a fresh install refuses a tampered user device state and converges once repaired", async () => {
  world = await World.create();
  const { alice, bob, document, bobDevice } = await sharedFolder(world);
  const ref = world.documentRef(document);
  // Restart Alice so her edits are signed by her enrolled device key, forcing
  // readers to verify her user device chain.
  const aliceEnrolled = await world.restartDevice(alice);
  await world.editDocument(
    alice,
    document,
    "seed\ndevice-signed line\n",
    aliceEnrolled,
  );
  expect(await readText(bobDevice, ref)).toBe("seed\ndevice-signed line\n");

  const repair = await tamperNewestUserDeviceState(alice.userId);
  const fresh = await world.newDevice(bob);
  expect(await readText(fresh, ref)).not.toBe("seed\ndevice-signed line\n");
  expect(incidentCodes(fresh)).toEqual(
    expect.arrayContaining([expect.stringContaining("invalid_shape")]),
  );

  await repair();
  expect(await readText(fresh, ref)).toBe("seed\ndevice-signed line\n");
  expect(incidentCodes(fresh)).toEqual(
    expect.arrayContaining([expect.stringContaining("invalid_shape")]),
  );
}, 180_000);

// A compromised database injects a forged direct grant for an unauthorized
// organization member (Carol), together with a valid-shape ML-KEM-1024
// container KEK wrap targeting Carol's real user encryption key and a
// discovery publication bump. Both layers fail closed:
// 1. The honest API ignores unsigned grant projections and verifies the signed
//    access manifest, omitting the folder from Carol's discovery and refusing
//    direct writer-projection queries with 403.
// 2. Even if a compromised API relays the folder listing and signed manifest
//    with the forged key wrap directly to Carol's client, her SDK rejects the
//    forged grant/wrap with a security incident and never adopts the folder or
//    discloses plaintext.
test("a forged grant projection with discovery publication and a fake key wrap fails closed at API and client", async () => {
  world = await World.create();
  const { alice, document, aliceDevice, bobDevice } = await sharedFolder(world);
  const carol = await world.register("carol");
  await world.addToOrganization(alice, carol);
  const carolDevice = carol.devices[0];
  if (!carolDevice) throw new Error("Expected Carol's device");

  const privateFolder = await world.createFolder(
    alice,
    world.root(alice),
    "Executive",
  );
  const secretDoc = await world.createDocument(
    alice,
    privateFolder,
    "top secret\n",
  );
  const secretRef = world.documentRef(secretDoc);
  await (await carolDevice.tree()).refresh();
  expect(await readText(carolDevice, secretRef)).toBeNull();

  // Capture Alice's genuine writer projection and container summary BEFORE DB
  // tampering so Layer 2 can model a compromised API that splices Carol's
  // forged key wrap past the server's integrity check.
  const aliceProjectionBefore = (await (
    await fetch(
      `${aliceDevice.apiOrigin}/containers/writer-projections/query`,
      {
        body: JSON.stringify({
          containerIds: [privateFolder.id],
          includeMetadataDocument: true,
        }),
        headers: {
          authorization: `Bearer ${aliceDevice.sdk.session.authToken}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    )
  ).json()) as {
    results: Array<{
      projection?: {
        containerKeks: Array<{ wraps: Array<Record<string, unknown>> }>;
      };
    }>;
  };
  const aliceFolderList = (await (
    await fetch(`${aliceDevice.apiOrigin}/containers/parent-lanes/query`, {
      body: JSON.stringify({
        lanes: [
          { laneId: "l0", parentId: world.root(alice).id, watermark: null },
        ],
      }),
      headers: {
        authorization: `Bearer ${aliceDevice.sdk.session.authToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    })
  ).json()) as {
    results: Array<{
      page?: {
        items: Array<{ readonly id?: string } & Record<string, unknown>>;
      };
    }>;
  };
  const forgedContainerItem = aliceFolderList.results[0]?.page?.items.find(
    (item) => item.id === privateFolder.id,
  );
  if (!forgedContainerItem) {
    throw new Error("Expected Alice's listing to include Executive");
  }

  const { forgedWrap, repair } = await injectForgedGrant({
    containerId: privateFolder.id,
    targetUserId: carol.userId,
  });

  // Confirm both forged rows actually exist in Postgres.
  expect(
    Number(
      await selectValue(
        `SELECT count(*)::int FROM public.access_manifest_container_grant_projection
          WHERE container_id = '${privateFolder.id}' AND subject_id = '${carol.userId}'`,
      ),
    ),
  ).toBe(1);
  expect(
    Number(
      await selectValue(
        `SELECT count(*)::int FROM public.container_key_wraps
          WHERE recipient_id = '${carol.userId}'`,
      ),
    ),
  ).toBeGreaterThanOrEqual(1);

  // Layer 1 (honest API + compromised DB): discovery omits the forged folder,
  // direct writer-projection queries refuse Carol with 403, and even Alice's
  // own projection query fails closed with 409 `container_projection_state_invalid`.
  await (await carolDevice.tree()).refresh();
  expect(
    (await carolDevice.tree())
      .getSnapshot()
      .nodes.some((node) => node.id === privateFolder.id),
  ).toBe(false);
  const directQuery = await fetch(
    `${carolDevice.apiOrigin}/containers/writer-projections/query`,
    {
      body: JSON.stringify({ containerIds: [privateFolder.id] }),
      headers: {
        authorization: `Bearer ${carolDevice.sdk.session.authToken}`,
        "content-type": "application/json",
      },
      method: "POST",
    },
  );
  expect(directQuery.status).toBe(200);
  const directBody = (await directQuery.json()) as {
    results: Array<{ failure?: { status: number } }>;
  };
  expect(directBody.results[0]?.failure?.status).toBe(403);
  const aliceAfterTamper = (await (
    await fetch(
      `${aliceDevice.apiOrigin}/containers/writer-projections/query`,
      {
        body: JSON.stringify({ containerIds: [privateFolder.id] }),
        headers: {
          authorization: `Bearer ${aliceDevice.sdk.session.authToken}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    )
  ).json()) as {
    results: Array<{ failure?: { code?: string; status: number } }>;
  };
  expect(aliceAfterTamper.results[0]?.failure).toMatchObject({
    code: "container_projection_state_invalid",
    status: 409,
  });
  expect(await readText(carolDevice, secretRef)).toBeNull();

  // Layer 2 (compromised API): serve `forgedContainerItem` in Carol's root
  // discovery lane AND Alice's real signed manifest bundle with Carol's forged
  // ML-KEM wrap appended to `containerKeks[0].wraps`.
  const forgedProjectionBody = structuredClone(aliceProjectionBefore);
  const targetKek =
    forgedProjectionBody.results[0]?.projection?.containerKeks.at(-1);
  if (!targetKek) {
    throw new Error("Expected container KEK in Alice's pre-tamper projection");
  }
  targetKek.wraps.push({ ...forgedWrap });

  const carolFresh = await world.newDevice(carol);
  carolFresh.transport.rewriteResponses(
    (req) =>
      req.path === "/containers/parent-lanes/query" &&
      typeof req.body === "object" &&
      req.body !== null &&
      Array.isArray(Reflect.get(req.body, "lanes")) &&
      Reflect.get(req.body, "lanes").some(
        (lane: unknown) =>
          typeof lane === "object" &&
          lane !== null &&
          Reflect.get(lane, "parentId") === null,
      ),
    (body) => {
      if (typeof body !== "object" || body === null) return body;
      const results = Reflect.get(body, "results");
      if (!Array.isArray(results) || results.length === 0) return body;
      const [first, ...rest] = results;
      const page =
        typeof first === "object" && first !== null
          ? Reflect.get(first, "page")
          : null;
      const items =
        typeof page === "object" && page !== null
          ? Reflect.get(page, "items")
          : null;
      if (!Array.isArray(items)) return body;
      const alreadyListed = items.some(
        (item: unknown) =>
          typeof item === "object" &&
          item !== null &&
          Reflect.get(item, "id") === privateFolder.id,
      );
      if (alreadyListed) return body;
      return {
        ...body,
        results: [
          {
            ...first,
            page: {
              ...page,
              items: [
                ...items,
                { ...forgedContainerItem, effectiveAccessLevel: "write" },
              ],
            },
          },
          ...rest,
        ],
      };
    },
  );
  carolFresh.transport.overrideResponses(
    (req) =>
      req.path === "/containers/writer-projections/query" &&
      typeof req.body === "object" &&
      req.body !== null &&
      Array.isArray(Reflect.get(req.body, "containerIds")) &&
      Reflect.get(req.body, "containerIds").includes(privateFolder.id),
    () => Response.json(forgedProjectionBody),
  );

  // Carol's client receives the forged listing and the writer projection
  // containing her validly-shaped forged ML-KEM wrap: she cannot read the
  // secret document, and attempting to write into the forged folder trips the
  // client's cryptographic verifier (`document.sync` incident) instead of
  // encrypting to the forged key target.
  expect(await readText(carolFresh, secretRef)).toBeNull();
  const forgedWriteStore = carolFresh.sdk.documents.open({
    containerId: privateFolder.id,
    localId: crypto.randomUUID(),
  });
  await forgedWriteStore.setText("carol forged write\n");
  await carolFresh.idle().catch(() => undefined);
  expect(incidentCodes(carolFresh)).toContain("invalid_shape document.sync");
  expect(
    carolFresh.errors.some(({ cause }) =>
      String(cause).includes("KEK verification failed"),
    ),
  ).toBe(true);

  // Honest Alice and Bob remain unaffected on their shared folder; once
  // repaired, Alice's Executive projection recovers cleanly without restart.
  await world.editDocument(alice, document, "seed\nafter forged grant\n");
  expect(await readText(bobDevice, world.documentRef(document))).toBe(
    "seed\nafter forged grant\n",
  );
  expect(await readText(aliceDevice, secretRef)).toBe("top secret\n");

  await repair();
  const aliceAfterRepair = (await (
    await fetch(
      `${aliceDevice.apiOrigin}/containers/writer-projections/query`,
      {
        body: JSON.stringify({ containerIds: [privateFolder.id] }),
        headers: {
          authorization: `Bearer ${aliceDevice.sdk.session.authToken}`,
          "content-type": "application/json",
        },
        method: "POST",
      },
    )
  ).json()) as {
    results: Array<{ failure?: unknown; projection?: unknown }>;
  };
  expect(aliceAfterRepair.results[0]?.failure).toBeUndefined();
  expect(aliceAfterRepair.results[0]?.projection).toBeDefined();
  await (await carolDevice.tree()).refresh();
  expect(await readText(carolDevice, secretRef)).toBeNull();
}, 180_000);
