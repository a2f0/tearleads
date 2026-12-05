import postgresText from "../../../../docs/database/postgres.json?raw";
import sqliteText from "../../../../docs/database/sqlite.json?raw";
import { glossaryPages } from "../glossaryPages";
import type { DatabaseId } from "./databaseDocument";
import {
  createDatabaseReference,
  type DatabaseReference,
} from "./referencePages";

/**
 * The database references as the site builds them, from the generated
 * docs/database/*.json (packages/website/turbo.json declares them as inputs).
 * The website reads the documents rather than importing any schema package.
 */
export const databaseReferences: ReadonlyMap<DatabaseId, DatabaseReference> =
  new Map([
    ["postgres", createDatabaseReference(postgresText, glossaryPages)],
    ["sqlite", createDatabaseReference(sqliteText, glossaryPages)],
  ]);

export function databaseReference(database: DatabaseId): DatabaseReference {
  const reference = databaseReferences.get(database);
  if (reference === undefined) throw new Error(`No ${database} reference`);
  return reference;
}
