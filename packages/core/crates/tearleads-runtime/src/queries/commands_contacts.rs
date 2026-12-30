//! Contact projection listing (`listContacts`) and contact/document identity
//! candidate lookups (`listContactIdentityCandidates`) for `tearleads-engine-wasm`.

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::documents::ContactProjectionRecord;
use tearleads_core::canonical::StringMap;
use tearleads_proto::engine::v1::ContactSummary;

use crate::documents::commands_document_summaries::decode_avatar_meta;
use crate::host_bridge::{EngineHostCallbacks, HostStoragePort};
use crate::queries::commands_queries::{
    DocAvatarMeta, encode_avatar_summary_proto, sql_raw_str, sql_str, sql_u64,
};

pub(crate) struct ListContactIdentityCandidatesCoreInput<'a> {
    pub(crate) user_id: Option<&'a str>,
    pub(crate) alias: Option<&'a str>,
    pub(crate) document_id: Option<&'a str>,
    pub(crate) local_ids: Option<&'a [String]>,
    pub(crate) limit: usize,
}

pub(crate) struct ContactIdentityCandidateRow {
    pub(crate) local_id: String,
    pub(crate) document_id: Option<String>,
    pub(crate) container_id: Option<String>,
    pub(crate) recovery_document_id: Option<String>,
    pub(crate) user_id: Option<String>,
    pub(crate) first_name: Option<String>,
    pub(crate) last_name: Option<String>,
    pub(crate) nickname: Option<String>,
    pub(crate) encapsulation_public_key: Option<String>,
    pub(crate) is_self: bool,
    pub(crate) updated_at: Option<String>,
}

fn escape_sql_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn decode_identity_candidate_row(row: &SqlRow) -> ContactIdentityCandidateRow {
    ContactIdentityCandidateRow {
        local_id: sql_raw_str(row, "local_id"),
        document_id: sql_str(row, "document_id"),
        container_id: sql_str(row, "container_id"),
        recovery_document_id: sql_str(row, "recovery_document_id"),
        user_id: sql_str(row, "user_id"),
        first_name: sql_str(row, "first_name"),
        last_name: sql_str(row, "last_name"),
        nickname: sql_str(row, "nickname"),
        encapsulation_public_key: sql_str(row, "encapsulation_public_key"),
        is_self: sql_u64(row, "is_self") != 0,
        updated_at: sql_str(row, "updated_at"),
    }
}

/// Queries contact & document identity candidates by `userId`, `alias`,
/// `documentId`, or `localIds`.
#[inline(never)]
pub(crate) fn list_contact_identity_candidates_core<H: EngineHostCallbacks>(
    host: &H,
    input: &ListContactIdentityCandidatesCoreInput<'_>,
) -> Result<Vec<ContactIdentityCandidateRow>, (&'static str, String)> {
    let lim_i64 = i64::try_from(input.limit).unwrap_or(i64::MAX);
    let mut storage = HostStoragePort::new(host);

    if input.document_id.is_some() || input.local_ids.is_some() {
        let mut or_parts = Vec::new();
        let mut bindings = Vec::new();
        if let Some(lids) = input.local_ids
            && !lids.is_empty()
        {
            let ph = crate::queries::commands_query_scope::sql_placeholders_from(
                bindings.len() + 1,
                lids.len(),
            );
            or_parts.push(format!("d.local_id IN ({ph})"));
            for lid in lids {
                bindings.push(SqlValue::Text(lid.clone()));
            }
        }
        if let Some(did) = input.document_id {
            let idx = bindings.len() + 1;
            or_parts.push(format!(
                "(d.document_id = ?{idx} OR (d.document_id IS NULL AND d.recovery_document_id = ?{idx}))"
            ));
            bindings.push(SqlValue::Text(did.to_owned()));
        }
        if or_parts.is_empty() {
            return Ok(Vec::new());
        }
        let lim_idx = bindings.len() + 1;
        bindings.push(SqlValue::Integer(lim_i64));
        let res = storage
            .exec(&SqlQuery {
                sql: format!(
                    r#"SELECT d.local_id, d.document_id, d.recovery_document_id,
                              p.container_id, p.updated_at,
                              c.user_id, c.first_name, c.last_name, c.nickname,
                              c.encapsulation_public_key, c.is_self
                       FROM "documents" d
                       LEFT JOIN "document_projection" p ON p.local_id = d.local_id
                       LEFT JOIN "contact_projection" c ON c.local_id = d.local_id
                       WHERE d.app_kind = 'documents' AND ({})
                       ORDER BY p.updated_at DESC, d.local_id DESC LIMIT ?{lim_idx}"#,
                    or_parts.join(" OR ")
                ),
                bindings,
            })
            .map_err(crate::cmd_errors::repo_err)?;
        return Ok(res.rows.iter().map(decode_identity_candidate_row).collect());
    }

    let mut clauses = Vec::new();
    let mut bindings = Vec::new();
    if let Some(uid) = input.user_id {
        let idx = bindings.len() + 1;
        clauses.push(format!("c.user_id = ?{idx}"));
        bindings.push(SqlValue::Text(uid.to_owned()));
    }
    if let Some(al) = input.alias {
        let idx = bindings.len() + 1;
        let pat = format!("%{}%", escape_sql_like(&al.trim().to_lowercase()));
        clauses.push(format!(
            "(lower(c.nickname) LIKE ?{idx} ESCAPE '\\' OR lower(c.first_name) LIKE ?{idx} ESCAPE '\\' OR lower(c.last_name) LIKE ?{idx} ESCAPE '\\')"
        ));
        bindings.push(SqlValue::Text(pat));
    }
    let where_sql = if clauses.is_empty() {
        String::new()
    } else {
        format!("WHERE {}", clauses.join(" AND "))
    };
    let lim_idx = bindings.len() + 1;
    bindings.push(SqlValue::Integer(lim_i64));
    let res = storage
        .exec(&SqlQuery {
            sql: format!(
                r#"SELECT c.local_id, c.document_id, d.recovery_document_id,
                          c.container_id, c.updated_at, c.user_id, c.first_name,
                          c.last_name, c.nickname, c.encapsulation_public_key, c.is_self
                   FROM "contact_projection" c
                   LEFT JOIN "documents" d ON d.app_kind = 'documents' AND d.local_id = c.local_id
                   {where_sql}
                   ORDER BY c.is_self DESC, c.updated_at DESC, c.local_id ASC LIMIT ?{lim_idx}"#
            ),
            bindings,
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res.rows.iter().map(decode_identity_candidate_row).collect())
}

/// What the document behind a contact says and `contact_projection` does not.
pub(crate) struct ContactDocument {
    pub(crate) document_id: Option<String>,
    pub(crate) effective_access_level: Option<String>,
    pub(crate) avatar: Option<DocAvatarMeta>,
}

/// A contact without a document can only be read: there is nothing to write to.
impl Default for ContactDocument {
    fn default() -> Self {
        Self {
            document_id: None,
            effective_access_level: Some("read".to_owned()),
            avatar: None,
        }
    }
}

/// Encodes one projected contact and its document metadata into Protobuf.
pub(crate) fn encode_contact_summary_proto(
    contact: ContactProjectionRecord,
    document: ContactDocument,
) -> ContactSummary {
    ContactSummary {
        local_id: contact.local_id,
        document_id: contact.document_id.or(document.document_id),
        effective_access_level: document.effective_access_level,
        container_id: contact.container_id,
        first_name: contact.first_name,
        last_name: contact.last_name,
        nickname: contact.nickname,
        birthday: contact.birthday,
        user_id: contact.user_id,
        encapsulation_public_key: contact.encapsulation_public_key,
        is_self: contact.is_self,
        updated_at: contact.updated_at,
        avatar: document.avatar.map(encode_avatar_summary_proto),
    }
}

/// The documents behind the contacts of one container, or of all, by the local
/// ID that both have.
#[inline(never)]
pub(crate) fn load_contact_documents<S: StoragePort + ?Sized>(
    storage: &mut S,
    container_id: Option<&str>,
) -> Result<StringMap<ContactDocument>, (&'static str, String)> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT c.local_id, p.document_id, d.effective_access_level,
                           ab.blob_id, ab.storage_key, ab.mime_type, ab.byte_length
                    FROM "contact_projection" c
                    JOIN "document_projection" p ON p.local_id = c.local_id
                    LEFT JOIN "documents" d
                      ON d.app_kind = 'documents' AND d.local_id = c.local_id
                    LEFT JOIN "document_avatar_projection" av
                      ON av.local_id = c.local_id
                    LEFT JOIN "document_attachment_blob_projection" ab
                      ON ab.local_id = av.local_id AND ab.slot_id = av.slot_id
                     AND ab.detached_at IS NULL
                    WHERE ?1 IS NULL OR c.container_id = ?1"#
                .to_owned(),
            bindings: vec![container_id.map_or(SqlValue::Null, |id| SqlValue::Text(id.to_owned()))],
        })
        .map_err(crate::cmd_errors::repo_err)?;
    Ok(res
        .rows
        .iter()
        .filter_map(|row| {
            let document = ContactDocument {
                document_id: sql_str(row, "document_id"),
                effective_access_level: sql_str(row, "effective_access_level"),
                avatar: decode_avatar_meta(row),
            };
            Some((sql_str(row, "local_id")?, document))
        })
        .collect())
}
