import { db } from "@tearleads/api/test-runtime";
import { type SQL, sql } from "drizzle-orm";

/** Puts a tampered row back as it was, as an operator repairing it would. */
export type Repair = () => Promise<void>;

type Row<Column extends string> = Readonly<Record<Column, unknown>>;

async function onlyRow<Column extends string>(
  query: SQL,
  label: string,
): Promise<Row<Column>> {
  const result: { rows: Row<Column>[] } = await db.execute(query);
  const [row] = result.rows;
  if (!row || result.rows.length !== 1)
    throw new Error(`Expected one ${label}`);
  return row;
}

function text(value: unknown, column: string): string {
  if (typeof value !== "string") throw new Error(`Expected ${column} text`);
  return value;
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, name)
    : undefined;
}

/**
 * Flips one character of the ciphertext inside the newest committed update's
 * encrypted envelope for `documentId`, as a write below the API would. The
 * envelope keeps its fields and JSON shape, and the row keeps its sequence
 * and hashes, so only a device that checks the ciphertext can tell.
 */
export async function corruptNewestUpdate(documentId: string): Promise<Repair> {
  const row = await onlyRow<"id" | "data">(
    sql`SELECT id::text AS id, encrypted_data AS data
          FROM public.document_updates
         WHERE document_id = ${documentId}
         ORDER BY sequence DESC LIMIT 1`,
    "update",
  );
  const id = text(row.id, "update id");
  const original = text(row.data, "encrypted envelope");
  const ciphertext = text(
    field(JSON.parse(original), "ciphertext"),
    "envelope ciphertext",
  );
  const middle = Math.floor(ciphertext.length / 2);
  const flipped = `${ciphertext.slice(0, middle)}${ciphertext[middle] === "A" ? "B" : "A"}${ciphertext.slice(middle + 1)}`;
  const quoted = `"ciphertext":${JSON.stringify(ciphertext)}`;
  if (original.split(quoted).length !== 2) {
    throw new Error("Expected the ciphertext field once in the envelope");
  }
  const corrupted = original.replace(
    quoted,
    `"ciphertext":${JSON.stringify(flipped)}`,
  );
  await db.execute(
    sql`UPDATE public.document_updates SET encrypted_data = ${corrupted} WHERE id = ${id}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.document_updates SET encrypted_data = ${original} WHERE id = ${id}`,
    );
  };
}

/**
 * Adds a field to the newest signed access manifest of `objectId`, as a
 * write below the API would. The manifest's stored hash no longer covers its
 * state.
 */
export async function tamperNewestManifest(objectId: string): Promise<Repair> {
  const row = await onlyRow<"id" | "state">(
    sql`SELECT id::text AS id, state::text AS state
          FROM public.access_manifests
         WHERE object_id = ${objectId}
         ORDER BY epoch DESC LIMIT 1`,
    "access manifest",
  );
  const id = text(row.id, "manifest id");
  const original = text(row.state, "manifest state");
  const tampered = JSON.stringify({ ...JSON.parse(original), chaos: true });
  await db.execute(
    sql`UPDATE public.access_manifests SET state = ${tampered}::jsonb WHERE id = ${id}`,
  );
  return async () => {
    await db.execute(
      sql`UPDATE public.access_manifests SET state = ${original}::jsonb WHERE id = ${id}`,
    );
  };
}
