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

/**
 * Flips one character of the newest committed update's ciphertext for
 * `documentId`, as a write below the API would: the row keeps its shape,
 * sequence, and hashes, so only a device that decrypts it can tell.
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
  const original = text(row.data, "ciphertext");
  const middle = Math.floor(original.length / 2);
  const flipped = original[middle] === "A" ? "B" : "A";
  const corrupted = `${original.slice(0, middle)}${flipped}${original.slice(middle + 1)}`;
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
         ORDER BY version DESC LIMIT 1`,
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
