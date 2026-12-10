import type { TableComments } from "./schemaComments";

export interface DescribedColumn {
  readonly key: string;
  readonly name: string;
  readonly type: string;
  readonly notNull: boolean;
  readonly default: string | null;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly uniqueName?: string | null;
  readonly enumValues: readonly string[] | null;
}

export interface NamedConstraint {
  readonly name: string | null;
}

export interface DescribedTable {
  readonly exportName: string;
  readonly name: string;
  readonly kind?: "table" | "virtual";
  readonly columns: readonly DescribedColumn[];
  readonly primaryKeys: readonly (NamedConstraint & {
    readonly columns: readonly string[];
  })[];
  readonly uniqueConstraints: readonly (NamedConstraint & {
    readonly columns: readonly string[];
  })[];
  readonly indexes: readonly (NamedConstraint & {
    readonly unique: boolean;
    readonly columns: readonly string[];
    readonly where: string | null;
    readonly method: string | null;
  })[];
  readonly foreignKeys: readonly (NamedConstraint & {
    readonly columns: readonly string[];
    readonly foreignTable: string;
    readonly foreignColumns: readonly string[];
    readonly onDelete: string | null;
    readonly onUpdate: string | null;
  })[];
  readonly checks: readonly (NamedConstraint & {
    readonly expression: string;
  })[];
  readonly ddl?: readonly string[];
}

export interface Description {
  readonly migrations: readonly string[];
  readonly tables: readonly DescribedTable[];
}

export interface DeclaredTable extends TableComments {
  readonly file: string;
}
