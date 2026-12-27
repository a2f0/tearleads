//! Canonical SQLite tables for principal policy history evidence, verification stages, and retained key envelopes.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Entries are selected by their exact signed leaf, including signature bytes,
/// or by state hash to supply a held head state to public history reads.
///
/// Columns:
/// - `scope_id`: Evidence scope the entry belongs to, as in
///   `principal_history_prefixes`.
/// - `organization_id`: Organization of the evidence scope.
/// - `leaf_hash`: Hex SHA-256 history-index leaf of the entry's signed state, covering
///   its principal, version, key epoch and fingerprint, state hash, and
///   signature.
/// - `identity_bundle_format`: Format of the principal identity data in this row. Always `1`.
/// - `entry_json`: JSON of the signed state chain entry as served: `state`, `projection`,
///   and `grants`. The state-hash index reads `$.state.stateHash`.
const PRINCIPAL_HISTORY_ENTRIES: TableDefinition = TableDefinition {
    name: "principal_history_entries",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_entries" (
  "scope_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "leaf_hash" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "entry_json" TEXT NOT NULL,
  PRIMARY KEY ("scope_id", "leaf_hash")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "principal_history_entries_organization_idx" ON "principal_history_entries" ("organization_id")"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_entries_state_hash_idx" ON "principal_history_entries" (json_extract(CASE WHEN json_valid("entry_json") THEN "entry_json" END, '$.state.stateHash'))"#,
    ],
    required_columns: &["identity_bundle_format"],
};

/// One row per hash a scope's graph mentions. Child hashes are set once the
/// node itself is stored: that untrusted proof material is checked against a
/// locally restored private root. A row without them is a liveness placeholder
/// for a referenced hash, such as a leaf or a root not stored yet. The count and
/// `managed` flag are disposable liveness hints for reclamation.
///
/// Columns:
/// - `scope_id`: Evidence scope the node belongs to, as in `principal_history_prefixes`.
/// - `organization_id`: Organization of the evidence scope. Reference decrements and
///   reclamation change only rows in the scope's organization.
/// - `hash`: Hex SHA-256 hash the row tracks: a stored index node, or a leaf or root
///   referenced before it is stored.
/// - `reference_count`: Live incoming edges: stored parent nodes, plus prefix and stage rows
///   whose `rootHash` names this hash. Decrements stop at zero.
/// - `managed`: Set when this client stores the node's children. Reclamation deletes
///   only managed rows whose count is zero; placeholders start unmanaged.
/// - `left_hash`: Left child hash of a stored node; null for a placeholder.
/// - `right_hash`: Right child hash of a stored node; null for a placeholder.
const PRINCIPAL_HISTORY_NODES: TableDefinition = TableDefinition {
    name: "principal_history_nodes",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_nodes" (
  "scope_id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "hash" TEXT NOT NULL,
  "reference_count" INTEGER NOT NULL,
  "managed" INTEGER NOT NULL,
  "left_hash" TEXT,
  "right_hash" TEXT,
  PRIMARY KEY ("scope_id", "hash")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "principal_history_nodes_reclaim_idx" ON "principal_history_nodes" ("scope_id", "organization_id", "managed", "reference_count", "hash")"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_nodes_organization_idx" ON "principal_history_nodes" ("organization_id")"#,
    ],
    required_columns: &["reference_count"],
};

/// A completed, locally authenticated prefix; never an application trust pin.
///
/// Columns:
/// - `scope_id`: Evidence scope: hex SHA-256 of the organization, the principal's type
///   and id, and the history context. One prefix per scope.
/// - `organization_id`: Organization the principal history belongs to.
/// - `version`: Policy version of the verified head the prefix reaches.
/// - `identity_bundle_format`: Format of the principal identity data in this row. Always `1`.
/// - `head_json`: Canonical JSON of the verified head: `principalType`, `principalId`,
///   `version`, `keyEpoch`, `stateHash`, and `keyFingerprint`.
/// - `current_json`: JSON of the head's current artifacts: `currentState`, `currentPayload`,
///   `currentProjection`, `currentGrants`, and `currentMemberEnvelopes`. A
///   public history, which carries no private artifacts, stores the
///   canonical JSON of the newest cited authority group head, or `null`.
/// - `progress`: Sealed verifier progress, `v3.<iv>.<ciphertext>` with base64 parts:
///   AES-GCM under a key derived from the local key, bound to the row's
///   scope, organization, version, `headJson`, and `currentJson`. Writers
///   compare it to detect a concurrent replacement.
/// - `root_hash`: Hex root hash of the history index the prefix proves; the prefix keeps
///   that `principal_history_nodes` row live. A disposable liveness hint;
///   null holds no reference.
const PRINCIPAL_HISTORY_PREFIXES: TableDefinition = TableDefinition {
    name: "principal_history_prefixes",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_prefixes" (
  "scope_id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "head_json" TEXT NOT NULL,
  "current_json" TEXT NOT NULL,
  "progress" TEXT NOT NULL,
  "root_hash" TEXT
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "principal_history_prefixes_key_fingerprint_idx" ON "principal_history_prefixes" (json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.currentState.keyFingerprint'), "version" desc)"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_prefixes_organization_idx" ON "principal_history_prefixes" ("organization_id")"#,
    ],
    required_columns: &["current_json", "root_hash", "identity_bundle_format"],
};

/// Provisional, locally authenticated verification work; never an app
/// checkpoint. `scopeId`, `touchedAt`, and `rootHash` are retention hints,
/// never authenticated recovery state.
///
/// Columns:
/// - `id`: Hex SHA-256 of the organization, the expected head (principal, version,
///   key epoch, state hash, key fingerprint), and the history context. One
///   stage per head being verified.
/// - `organization_id`: Organization the principal history belongs to.
/// - `scope_id`: Evidence scope of the principal history the stage belongs to, as in
///   `principal_history_prefixes`; an eviction hint.
/// - `identity_bundle_format`: Format of the principal identity data in this row. Always `1`.
/// - `current_json`: JSON of the head's current artifacts: `currentState`, `currentPayload`,
///   `currentProjection`, `currentGrants`, and `currentMemberEnvelopes`. A
///   public history stores the canonical JSON of the newest cited authority
///   group head, or `null`.
/// - `after_version`: Policy version verified through; the next history page is requested
///   after it. A complete stage holds the head's version minus one.
/// - `complete`: Whether the history is verified through the head.
/// - `touched_at`: Epoch milliseconds when a writer last saved or used the stage; an
///   eviction hint.
/// - `progress`: Sealed verifier progress, `v3.<iv>.<ciphertext>` with base64 parts:
///   AES-GCM under a key derived from the local key, bound to the row's id,
///   organization, head, `afterVersion`, `complete`, and `currentJson`. A
///   save fails when another writer replaced it after the load.
/// - `root_hash`: Hex root hash of the history index the stage has verified; the stage
///   keeps that `principal_history_nodes` row live. A disposable liveness
///   hint; null holds no reference.
const PRINCIPAL_HISTORY_STAGES: TableDefinition = TableDefinition {
    name: "principal_history_stages",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_history_stages" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "organization_id" TEXT NOT NULL,
  "scope_id" TEXT NOT NULL,
  "identity_bundle_format" INTEGER NOT NULL DEFAULT 1,
  "current_json" TEXT NOT NULL,
  "after_version" INTEGER NOT NULL,
  "complete" INTEGER NOT NULL,
  "touched_at" INTEGER NOT NULL,
  "progress" TEXT NOT NULL,
  "root_hash" TEXT
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_key_fingerprint_idx" ON "principal_history_stages" (json_extract(CASE WHEN json_valid("current_json") THEN "current_json" END, '$.currentState.keyFingerprint'), "complete", "after_version" desc)"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_organization_idx" ON "principal_history_stages" ("organization_id")"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_scope_idx" ON "principal_history_stages" ("scope_id", "organization_id", "complete", "after_version" desc, "touched_at" desc, "id")"#,
        r#"CREATE INDEX IF NOT EXISTS "principal_history_stages_incomplete_idx" ON "principal_history_stages" ("scope_id", "organization_id", "complete", "touched_at" desc, "id")"#,
    ],
    required_columns: &[
        "scope_id",
        "touched_at",
        "root_hash",
        "identity_bundle_format",
    ],
};

/// Encrypted key candidates survive disposable progress reclamation.
///
/// Columns:
/// - `organization_id`: Organization of the principal history the envelopes came from.
/// - `principal_type`: Managed principal kind: `group` or `organization`.
/// - `principal_id`: Managed principal id.
/// - `key_fingerprint`: Hex SHA-256 fingerprint of the principal key the envelopes wrap;
///   candidate lookups match on it.
/// - `version`: Policy version of the head that supplied the envelopes. A candidate
///   from an older version never replaces a newer one.
/// - `envelopes_json`: JSON of that head's `currentMemberEnvelopes`: `principalType`,
///   `principalId`, `epoch`, `stateHash`, and `envelopes`, the principal
///   secret key wrapped to each member key. Read as a candidate when
///   unwrapping the principal key with this fingerprint.
const PRINCIPAL_KEY_ENVELOPE_ARCHIVE: TableDefinition = TableDefinition {
    name: "principal_key_envelope_archive",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "principal_key_envelope_archive" (
  "organization_id" TEXT NOT NULL,
  "principal_type" TEXT NOT NULL,
  "principal_id" TEXT NOT NULL,
  "key_fingerprint" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "envelopes_json" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "principal_type", "principal_id", "key_fingerprint")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "principal_key_envelope_archive_fingerprint_idx" ON "principal_key_envelope_archive" ("key_fingerprint", "version")"#,
    ],
    required_columns: &[],
};

/// Verified immutable organization directory payloads keyed by the signed
/// organization policy version and state hash. Readers must re-check
/// `payload_ciphertext_hash` against the verified `principal_history_entries`
/// state's `payloadCiphertextHash` before trusting `ciphertext`.
///
/// Columns:
/// - `organization_id`: Organization the directory payload belongs to.
/// - `version`: Organization policy version that signed this directory.
/// - `state_hash`: Hex SHA-256 `stateHash` of that signed organization policy version.
/// - `payload_ciphertext_hash`: Hex SHA-256 digest of `ciphertext` matching
///   `state.payloadCiphertextHash`.
/// - `ciphertext`: Verified base64-encoded v2 organization authority descriptor payload.
const ORGANIZATION_POLICY_DIRECTORIES: TableDefinition = TableDefinition {
    name: "organization_policy_directories",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "organization_policy_directories" (
  "organization_id" TEXT NOT NULL,
  "version" INTEGER NOT NULL,
  "state_hash" TEXT NOT NULL,
  "payload_ciphertext_hash" TEXT NOT NULL,
  "ciphertext" TEXT NOT NULL,
  PRIMARY KEY ("organization_id", "version", "state_hash")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "organization_policy_directories_org_version_idx" ON "organization_policy_directories" ("organization_id", "version" DESC)"#,
    ],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    ORGANIZATION_POLICY_DIRECTORIES,
    PRINCIPAL_HISTORY_ENTRIES,
    PRINCIPAL_HISTORY_NODES,
    PRINCIPAL_HISTORY_PREFIXES,
    PRINCIPAL_HISTORY_STAGES,
    PRINCIPAL_KEY_ENVELOPE_ARCHIVE,
];
