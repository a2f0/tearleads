import {
  type ExecSql,
  runSerializedSqlMutation,
  type SqlRow,
} from "@tearleads/client-sdk/sqlite";
import {
  createDocument,
  encodeEncodedVersionVector,
  encodeVersionVector,
  exportUpdatesSince,
  importUpdates,
  LoroMap,
  updateText,
} from "@tearleads/loro";

function rowField(row: SqlRow | undefined, key: string): unknown {
  return row ? row[key] : undefined;
}

function rowString(row: SqlRow | undefined, key: string): string {
  return String(rowField(row, key) ?? "");
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function updateSearchIndexInTx(
  txExec: ExecSql,
  params: {
    readonly localId: string;
    readonly title: string;
    readonly text: string;
    readonly endVv: string;
  },
): Promise<void> {
  const prevRows = await txExec(
    "SELECT search_rowid, title, structured_text, attachment_text, body_text, type_text FROM document_search_content WHERE local_id = ?",
    [params.localId],
  );
  const prev = prevRows[0];
  const prevRowId = rowField(prev, "search_rowid");
  if (typeof prevRowId === "number") {
    await txExec(
      `INSERT INTO document_search_fts_word
         (document_search_fts_word, rowid, title, structured_text, attachment_text, body_text, type_text)
       VALUES ('delete', ?, ?, ?, ?, ?, ?)`,
      [
        prevRowId,
        rowString(prev, "title"),
        rowString(prev, "structured_text"),
        rowString(prev, "attachment_text"),
        rowString(prev, "body_text"),
        rowString(prev, "type_text"),
      ],
    );
    await txExec(
      `INSERT INTO document_search_fts_trigram
         (document_search_fts_trigram, rowid, title, structured_text, attachment_text, body_text)
       VALUES ('delete', ?, ?, ?, ?, ?)`,
      [
        prevRowId,
        rowString(prev, "title"),
        rowString(prev, "structured_text"),
        rowString(prev, "attachment_text"),
        rowString(prev, "body_text"),
      ],
    );
    await txExec(
      `UPDATE document_search_content
         SET title = ?, structured_text = '', attachment_text = '', body_text = ?, type_text = 'note notes', index_version = 2, snapshot_end_version = ?
       WHERE search_rowid = ?`,
      [params.title, params.text, params.endVv, prevRowId],
    );
    await txExec(
      `INSERT INTO document_search_fts_word (rowid, title, structured_text, attachment_text, body_text, type_text)
       VALUES (?, ?, '', '', ?, 'note notes')`,
      [prevRowId, params.title, params.text],
    );
    await txExec(
      `INSERT INTO document_search_fts_trigram (rowid, title, structured_text, attachment_text, body_text)
       VALUES (?, ?, '', '', ?)`,
      [prevRowId, params.title, params.text],
    );
    return;
  }

  await txExec(
    `INSERT INTO document_search_content
       (local_id, title, structured_text, attachment_text, body_text, type_text, index_version, snapshot_end_version)
     VALUES (?, ?, '', '', ?, 'note notes', 2, ?)`,
    [params.localId, params.title, params.text, params.endVv],
  );
  const inserted = await txExec(
    "SELECT search_rowid FROM document_search_content WHERE local_id = ?",
    [params.localId],
  );
  const searchRowId = rowField(inserted[0], "search_rowid");
  if (typeof searchRowId === "number") {
    await txExec(
      `INSERT INTO document_search_fts_word (rowid, title, structured_text, attachment_text, body_text, type_text)
       VALUES (?, ?, '', '', ?, 'note notes')`,
      [searchRowId, params.title, params.text],
    );
    await txExec(
      `INSERT INTO document_search_fts_trigram (rowid, title, structured_text, attachment_text, body_text)
       VALUES (?, ?, '', '', ?)`,
      [searchRowId, params.title, params.text],
    );
  }
}

async function writeDocumentSaveTransaction(
  txExec: ExecSql,
  params: {
    readonly localId: string;
    readonly containerId: string;
    readonly organizationId: string;
    readonly title: string;
    readonly text: string;
    readonly updateId: string;
    readonly updateB64: string;
    readonly startVv: string | null;
    readonly endVv: string;
    readonly nowIso: string;
  },
): Promise<void> {
  await txExec("BEGIN IMMEDIATE");
  try {
    await txExec(
      `INSERT INTO documents (app_kind, local_id, document_id, access_epoch, effective_access_level, snapshot_end_version, updated_at)
       VALUES (?, ?, NULL, 1, 'admin', ?, ?)
       ON CONFLICT(app_kind, local_id) DO UPDATE SET
         snapshot_end_version = excluded.snapshot_end_version,
         updated_at = excluded.updated_at`,
      ["documents", params.localId, params.endVv, params.nowIso],
    );
    await txExec(
      `INSERT INTO document_history_updates
         (id, app_kind, local_id, update_data, origin, created_at, update_id, partial_start_version_vector, partial_end_version_vector, rekey_count)
       VALUES (?, ?, ?, ?, 'local', ?, ?, ?, ?, 0)`,
      [
        params.updateId,
        "documents",
        params.localId,
        params.updateB64,
        params.nowIso,
        params.updateId,
        params.startVv,
        params.endVv,
      ],
    );
    await txExec(
      `INSERT INTO document_projection
         (local_id, document_id, container_id, organization_id, document_kind, icon, title, updated_at)
       VALUES (?, NULL, ?, ?, 'note', NULL, ?, ?)
       ON CONFLICT(local_id) DO UPDATE SET
         container_id = excluded.container_id,
         organization_id = excluded.organization_id,
         title = excluded.title,
         updated_at = excluded.updated_at`,
      [
        params.localId,
        params.containerId,
        params.organizationId,
        params.title,
        params.nowIso,
      ],
    );
    await txExec(
      `INSERT INTO document_projection_text (local_id, text, attachment_names)
       VALUES (?, ?, '{}')
       ON CONFLICT(local_id) DO UPDATE SET text = excluded.text`,
      [params.localId, params.text],
    );
    await updateSearchIndexInTx(txExec, {
      endVv: params.endVv,
      localId: params.localId,
      text: params.text,
      title: params.title,
    });
    await txExec(
      `INSERT INTO document_container_projection (document_id, container_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(document_id, container_id) DO UPDATE SET updated_at = excluded.updated_at`,
      [params.localId, params.containerId, params.nowIso],
    );
    await txExec("COMMIT");
  } catch (error) {
    await txExec("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function saveDocumentViaSqliteWorker(
  execSql: ExecSql,
  params: {
    readonly localId: string;
    readonly containerId: string;
    readonly organizationId: string;
    readonly title: string;
    readonly text: string;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const existingRows = await execSql(
    "SELECT local_id FROM documents WHERE app_kind = ? AND local_id = ?",
    ["documents", params.localId],
  );
  const doc = await createDocument(`bench-peer-${params.localId}`);
  try {
    let startVv: string | null = null;
    if (existingRows.length > 0) {
      const historyRows = await execSql(
        "SELECT update_data FROM document_history_updates WHERE app_kind = ? AND local_id = ? ORDER BY created_at ASC, rowid ASC",
        ["documents", params.localId],
      );
      const blobs = historyRows
        .map((row) => rowField(row, "update_data"))
        .filter((d): d is string => typeof d === "string" && d.length > 0)
        .map(decodeBase64);
      if (blobs.length > 0) {
        importUpdates(doc, blobs);
      }
      startVv = encodeEncodedVersionVector(doc.oplogVersion());
    } else {
      doc.getMap("meta").set("kind", "note");
    }

    doc.getMap("fields").set("title", params.title);
    updateText(doc, params.text);
    doc.commit();

    const updateB64 = encodeBase64(exportUpdatesSince(doc, startVv));
    const endVv = encodeVersionVector(doc);
    const updateId = crypto.randomUUID();
    await runSerializedSqlMutation(execSql, (txExec) =>
      writeDocumentSaveTransaction(txExec, {
        ...params,
        endVv,
        nowIso,
        startVv,
        updateB64,
        updateId,
      }),
    );
  } finally {
    doc.free();
  }
}

export async function readDocumentViaSqliteWorker(
  execSql: ExecSql,
  localId: string,
): Promise<{
  readonly localId: string;
  readonly title: string;
  readonly text: string;
}> {
  const docRows = await execSql(
    "SELECT local_id, sync_failure_code FROM documents WHERE app_kind = ? AND local_id = ?",
    ["documents", localId],
  );
  if (docRows.length === 0) {
    throw new Error(`Document '${localId}' not found`);
  }
  const checkpointRows = await execSql(
    "SELECT snapshot FROM document_history_checkpoints WHERE app_kind = ? AND local_id = ?",
    ["documents", localId],
  );
  const historyRows = await execSql(
    "SELECT update_data FROM document_history_updates WHERE app_kind = ? AND local_id = ? ORDER BY created_at ASC, rowid ASC",
    ["documents", localId],
  );
  const doc = await createDocument(`bench-read-${localId}`);
  try {
    const snap = rowField(checkpointRows[0], "snapshot");
    if (typeof snap === "string" && snap.length > 0) {
      doc.import(decodeBase64(snap));
    }
    const blobs = historyRows
      .map((row) => rowField(row, "update_data"))
      .filter((d): d is string => typeof d === "string" && d.length > 0)
      .map(decodeBase64);
    if (blobs.length > 0) {
      importUpdates(doc, blobs);
    }
    const fields = doc.getMap("fields");
    const rawTitle = fields instanceof LoroMap ? fields.get("title") : "";
    const title = typeof rawTitle === "string" ? rawTitle : "";
    return { localId, title, text: doc.getText("text").toString() };
  } finally {
    doc.free();
  }
}

export async function searchDocumentsHybridViaSqliteWorker(
  execSql: ExecSql,
  limit: number,
): Promise<string[]> {
  const seen = new Set<string>();
  const results: string[] = [];
  const wordRows = await execSql(
    `SELECT c.local_id
     FROM document_search_fts_word AS f
     JOIN document_search_content AS c ON c.search_rowid = f.rowid
     WHERE document_search_fts_word MATCH ?
     ORDER BY bm25(document_search_fts_word, 10.0, 4.0, 3.0, 2.0, 1.0) ASC, c.local_id ASC
     LIMIT ?`,
    ['"alpha"* "token"*', limit],
  );
  for (const row of wordRows) {
    const id = rowField(row, "local_id");
    if (typeof id === "string" && !seen.has(id)) {
      seen.add(id);
      results.push(id);
    }
  }
  if (results.length < limit) {
    const trigramRows = await execSql(
      `SELECT c.local_id
       FROM document_search_fts_trigram AS f
       JOIN document_search_content AS c ON c.search_rowid = f.rowid
       WHERE document_search_fts_trigram MATCH ?
       ORDER BY bm25(document_search_fts_trigram, 10.0, 4.0, 3.0, 2.0) ASC, c.local_id ASC
       LIMIT ?`,
      ['"alpha" "token"', limit],
    );
    for (const row of trigramRows) {
      const id = rowField(row, "local_id");
      if (typeof id === "string" && !seen.has(id)) {
        seen.add(id);
        results.push(id);
        if (results.length >= limit) break;
      }
    }
  }
  return results;
}
