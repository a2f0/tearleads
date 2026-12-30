import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { readJournalMigrations } from "./adapters/migrationHistory";

const OWNERS_MIGRATION = "0009_document_peer_owners";
const DEVICE_SCOPED_OWNERS_MIGRATION = "0035_device_scoped_peer_owners";

const NO_USER = "00000000-0000-0000-0000-000000000000";

async function runMigrationStatements(
  client: PGlite,
  statements: readonly string[],
) {
  await client.transaction(async (tx) => {
    for (const statement of statements) await tx.exec(statement);
  });
}

function insertSpanRow(
  client: PGlite,
  documentId: string,
  updateId: string,
  peerId: string,
  [start, end]: readonly [number, number],
) {
  return client.query(
    "INSERT INTO document_update_spans (document_id, update_id, peer_id, start_counter, end_counter) VALUES ($1, $2, $3, $4, $5)",
    [documentId, updateId, peerId, start, end],
  );
}

test("the peer-owner backfill gives each committed peer the user of its first update", async () => {
  const client = new PGlite();
  const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
  const users = { alice: crypto.randomUUID(), bob: crypto.randomUUID() };
  // The identity column numbers updates in insertion order.
  const insertUpdate = async (documentId: string, fingerprint: string) => {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO document_updates (id, document_id, access_epoch, author_fingerprint, encrypted_data, byte_length, partial_start_version_vector, partial_end_version_vector, plaintext_hash)
       VALUES ($1, $2, 1, $3, 'data', 4, 'start', 'end', 'hash')`,
      [id, documentId, fingerprint],
    );
    return id;
  };
  try {
    const migrations = readJournalMigrations(folder);
    for (const migration of migrations.filter(
      (m) => m.tag < OWNERS_MIGRATION,
    )) {
      await runMigrationStatements(client, migration.sql);
    }
    for (const [name, id] of Object.entries(users)) {
      await client.query(
        "INSERT INTO users (id, fingerprint, signing_public_key, encapsulation_public_key, encapsulation_key_fingerprint, default_organization_id) VALUES ($1, $2, 'signing', 'encapsulation', $2, $1)",
        [id, `${name}-fingerprint`],
      );
    }
    const bobFirst = await insertUpdate(first, "bob-fingerprint");
    const aliceLater = await insertUpdate(first, "alice-fingerprint");
    const bobLast = await insertUpdate(first, "bob-fingerprint");
    const unknownAuthor = await insertUpdate(first, "unknown-fingerprint");
    const aliceAfterUnknown = await insertUpdate(first, "alice-fingerprint");
    const aliceElsewhere = await insertUpdate(second, "alice-fingerprint");
    // Spans go in against sequence order, so only the sequence can pick.
    await insertSpanRow(client, first, bobLast, "2", [2, 4]);
    await insertSpanRow(client, first, aliceLater, "2", [0, 2]);
    await insertSpanRow(client, first, aliceLater, "1", [3, 5]);
    await insertSpanRow(client, first, bobFirst, "1", [0, 3]);
    await insertSpanRow(client, first, unknownAuthor, "3", [0, 1]);
    await insertSpanRow(client, first, aliceAfterUnknown, "3", [1, 2]);
    await insertSpanRow(client, second, aliceElsewhere, "1", [0, 2]);

    // Only the backfill step: later steps may refuse a database that still
    // holds pre-cutover update rows, as 0010 does.
    for (const migration of migrations.filter(
      (m) => m.tag === OWNERS_MIGRATION,
    )) {
      await runMigrationStatements(client, migration.sql);
    }

    const { rows } = await client.query<{
      document_id: string;
      owner_user_id: string;
      peer_id: string;
    }>(
      "SELECT document_id, peer_id, owner_user_id FROM document_peer_owners ORDER BY document_id = $1 DESC, peer_id",
      [first],
    );
    // A peer whose first author has no user row goes to nobody, not to a
    // later author, so no user may extend it.
    expect(rows).toEqual([
      { document_id: first, owner_user_id: users.bob, peer_id: "1" },
      { document_id: first, owner_user_id: users.alice, peer_id: "2" },
      { document_id: first, owner_user_id: NO_USER, peer_id: "3" },
      { document_id: second, owner_user_id: users.alice, peer_id: "1" },
    ]);
  } finally {
    await client.close();
  }
});

test("0035 backfills device-scoped peer owners from earliest write headers and fails closed otherwise", async () => {
  const client = new PGlite();
  const folder = fileURLToPath(new URL("../drizzle", import.meta.url));
  const documentId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const aliceId = crypto.randomUUID();
  const bobId = crypto.randomUUID();
  const deviceId = "11111111-2222-4333-8444-555555555555";
  const stateHash = "a".repeat(64);
  const deviceFp = "b".repeat(64);
  const rootFp = "c".repeat(64);
  const bobFp = "d".repeat(64);
  let recordSeq = 0;
  const insertUpdate = async (
    fingerprint: string,
    header?: {
      readonly writerDeviceId: string;
      readonly writerKeyFingerprint: string;
      readonly writerUserId: string;
    },
  ) => {
    const id = crypto.randomUUID();
    recordSeq += 1;
    await client.query(
      `INSERT INTO document_updates (id, document_id, access_epoch, author_fingerprint, encrypted_data, byte_length, partial_start_version_vector, partial_end_version_vector, dependency_version_vector, plaintext_hash)
       VALUES ($1, $2, 1, $3, 'data', 4, 'start', 'end', 'dep', 'hash')`,
      [id, documentId, fingerprint],
    );
    if (header) {
      await client.query(
        `INSERT INTO document_content_write_headers (update_id, document_id, organization_id, content_key_epoch, content_record_id, nonce_domain_hash, header_hash, header, authorization_targets)
         VALUES ($1, $2, $3, 1, $4, $5, $6, $7::jsonb, '[]'::jsonb)`,
        [
          id,
          documentId,
          organizationId,
          `rec-${recordSeq}`,
          `ndh-${recordSeq}`,
          `hh-${recordSeq}`,
          JSON.stringify(header),
        ],
      );
    }
    return id;
  };
  const insertOwner = (peerId: string, ownerUserId: string) =>
    client.query(
      "INSERT INTO document_peer_owners (document_id, peer_id, owner_user_id) VALUES ($1, $2, $3)",
      [documentId, peerId, ownerUserId],
    );

  try {
    const migrations = readJournalMigrations(folder);
    for (const migration of migrations.filter(
      (m) => m.tag < DEVICE_SCOPED_OWNERS_MIGRATION,
    )) {
      await runMigrationStatements(client, migration.sql);
    }

    // Peer 1: device-signed earliest update -> stripped canonical device UUID.
    const uDevice = await insertUpdate(deviceFp, {
      writerDeviceId: `device:${deviceId}:${stateHash}`,
      writerKeyFingerprint: deviceFp,
      writerUserId: aliceId,
    });
    // Peer 2: root-signed earliest update with arbitrary root label -> 'root'.
    const uRoot = await insertUpdate(rootFp, {
      writerDeviceId: `signing-key:${rootFp}`,
      writerKeyFingerprint: rootFp,
      writerUserId: aliceId,
    });
    // Peer 3: earliest update lacks write header; later update has one -> fail closed.
    const uNoHeader = await insertUpdate(rootFp);
    const uLaterHeader = await insertUpdate(rootFp, {
      writerDeviceId: `device:${deviceId}:${stateHash}`,
      writerKeyFingerprint: deviceFp,
      writerUserId: aliceId,
    });
    // Peer 4: earliest write header's writerUserId differs from owner_user_id -> fail closed.
    const uWrongUser = await insertUpdate(bobFp, {
      writerDeviceId: "root",
      writerKeyFingerprint: bobFp,
      writerUserId: bobId,
    });

    await insertSpanRow(client, documentId, uDevice, "1", [0, 2]);
    await insertOwner("1", aliceId);

    await insertSpanRow(client, documentId, uRoot, "2", [0, 3]);
    await insertOwner("2", aliceId);

    await insertSpanRow(client, documentId, uNoHeader, "3", [0, 1]);
    await insertSpanRow(client, documentId, uLaterHeader, "3", [1, 2]);
    await insertOwner("3", aliceId);

    await insertSpanRow(client, documentId, uWrongUser, "4", [0, 1]);
    await insertOwner("4", aliceId);

    // Peer 5: owner row with no span rows -> fail closed.
    await insertOwner("5", aliceId);

    for (const migration of migrations.filter(
      (m) => m.tag === DEVICE_SCOPED_OWNERS_MIGRATION,
    )) {
      await runMigrationStatements(client, migration.sql);
    }

    const { rows } = await client.query<{
      owner_device_id: string;
      owner_key_fingerprint: string;
      owner_user_id: string;
      peer_id: string;
    }>(
      "SELECT peer_id, owner_user_id, owner_device_id, owner_key_fingerprint FROM document_peer_owners WHERE document_id = $1 ORDER BY peer_id",
      [documentId],
    );
    expect(rows).toEqual([
      {
        owner_device_id: deviceId,
        owner_key_fingerprint: deviceFp,
        owner_user_id: aliceId,
        peer_id: "1",
      },
      {
        owner_device_id: "root",
        owner_key_fingerprint: rootFp,
        owner_user_id: aliceId,
        peer_id: "2",
      },
      {
        owner_device_id: "",
        owner_key_fingerprint: "",
        owner_user_id: aliceId,
        peer_id: "3",
      },
      {
        owner_device_id: "",
        owner_key_fingerprint: "",
        owner_user_id: aliceId,
        peer_id: "4",
      },
      {
        owner_device_id: "",
        owner_key_fingerprint: "",
        owner_user_id: aliceId,
        peer_id: "5",
      },
    ]);
  } finally {
    await client.close();
  }
});
