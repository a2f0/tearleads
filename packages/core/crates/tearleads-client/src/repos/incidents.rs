//! Repository for `security_incidents` with canonical `incident_v1_<sha256>`
//! identity derivation matching `backup::anchors_terminal`.

use std::borrow::Cow;
use std::collections::BTreeMap;

use tearleads_core::canonical::{CanonicalJson, CanonicalObject};

pub use crate::backup::anchors_terminal::derive_security_incident_id;
use crate::ports::{SqlValue, StoragePort};

use super::{RepoError, exec_sql, opt_text, opt_text_bind, req_i64, req_text, run_in_savepoint};

/// Maximum `security_incidents` rows retained per trust domain.
pub const MAX_SECURITY_INCIDENTS_PER_DOMAIN: usize = 1_000;
const MAX_SAFE_OCCURRENCE_COUNT: i64 = 9_007_199_254_740_991;

/// Unpersisted write input for [`append_security_incident`].
///
/// The repository derives `evidence_hashes_json` (canonical JSON) and the
/// deterministic `incident_v1_<sha256>` row id internally so a caller can never
/// persist a forged or non-canonical incident row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityIncidentWrite {
    /// Canonical trust domain URL or `None`.
    pub trust_domain: Option<String>,
    /// Keying verification failure code.
    pub code: String,
    /// Operation that detected the incident.
    pub operation: String,
    /// Object kind (`blob`, `container`, `document`, `principal`, `user`, `unknown`).
    pub object_kind: String,
    /// Optional object id.
    pub object_id: Option<String>,
    /// Optional organization id.
    pub organization_id: Option<String>,
    /// Evidence hash entries (`key -> value`, keys must be non-empty).
    pub evidence_hashes: BTreeMap<String, String>,
    /// Earliest ISO-8601 detection timestamp.
    pub detected_at: String,
    /// Latest ISO-8601 detection timestamp.
    pub last_detected_at: String,
    /// Positive occurrence increment (`>= 1`).
    pub occurrence_count: i64,
}

/// Persisted security incident row read from `security_incidents`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecurityIncidentRecord {
    /// Deterministic `incident_v1_<sha256>` id derived from identity columns.
    pub id: String,
    /// Canonical trust domain URL or `None`.
    pub trust_domain: Option<String>,
    /// Keying verification failure code.
    pub code: String,
    /// Operation that detected the incident.
    pub operation: String,
    /// Object kind (`blob`, `container`, `document`, `principal`, `user`, `unknown`).
    pub object_kind: String,
    /// Optional object id.
    pub object_id: Option<String>,
    /// Optional organization id.
    pub organization_id: Option<String>,
    /// Canonical JSON object string (`Record<string, string>`).
    pub evidence_hashes_json: String,
    /// Earliest ISO-8601 detection timestamp.
    pub detected_at: String,
    /// Latest ISO-8601 detection timestamp.
    pub last_detected_at: String,
    /// Total observed occurrence count (`>= 1`).
    pub occurrence_count: i64,
}

/// Serializes `evidence_hashes` to canonical JSON (UTF-16 key order, matching
/// `serializeKeyingCanonicalJson` and `backup::anchors_terminal`).
///
/// Intentionally stricter at write time than TS `serializeEvidenceHashes`:
/// rejects empty evidence keys before persistence so no row is written that TS
/// `parseEvidenceHashes` would silently discard as `{}` on read.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`] if any key is empty.
pub fn serialize_canonical_evidence_hashes(
    evidence_hashes: &BTreeMap<String, String>,
) -> Result<String, RepoError> {
    let mut entries = Vec::with_capacity(evidence_hashes.len());
    for (k, v) in evidence_hashes {
        if k.is_empty() {
            return Err(RepoError::invalid_input(
                "security incident evidence hash key must not be empty",
            ));
        }
        entries.push((Cow::Borrowed(k.as_str()), CanonicalJson::from(v.as_str())));
    }
    let object = CanonicalObject::from_entries(entries)
        .map_err(|err| RepoError::InvalidInput(err.to_string()))?;
    Ok(CanonicalJson::Object(object).to_canonical_string())
}

/// Derives the canonical evidence JSON and deterministic `incident_v1_<sha256>`
/// id, upserts into `security_incidents` (aggregating `occurrence_count`,
/// `min(detected_at)`, and `max(last_detected_at)`), and prunes all overflow
/// rows beyond [`MAX_SECURITY_INCIDENTS_PER_DOMAIN`] (`1_000`) within the same
/// trust domain in one `LIMIT -1 OFFSET` pass (stricter than TS's single-row
/// trim if pre-existing overflow exists).
///
/// Returns `Ok(None)` when the trust domain is already at the retention cap and
/// this incident's `last_detected_at` / `id` fell outside the newest 1,000 rows.
///
/// # Errors
/// Returns [`RepoError::InvalidInput`], [`RepoError::Storage`], or
/// [`RepoError::CorruptRow`].
pub fn append_security_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    incident: &SecurityIncidentWrite,
) -> Result<Option<SecurityIncidentRecord>, RepoError> {
    if incident.occurrence_count < 1 || incident.occurrence_count > MAX_SAFE_OCCURRENCE_COUNT {
        return Err(RepoError::invalid_input(
            "security incident occurrence_count must be in 1..=9007199254740991",
        ));
    }
    let evidence_hashes_json = serialize_canonical_evidence_hashes(&incident.evidence_hashes)?;
    let id = derive_security_incident_id(
        incident.trust_domain.as_deref(),
        &incident.code,
        &incident.operation,
        &incident.object_kind,
        incident.object_id.as_deref(),
        incident.organization_id.as_deref(),
        &evidence_hashes_json,
    );
    run_in_savepoint(storage, "append_sec_incident", |tx| {
        let _ = exec_sql(
            tx,
            r#"INSERT INTO "security_incidents" (
                 id, trust_domain, code, operation, object_kind, object_id,
                 organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
               ON CONFLICT (id) DO UPDATE SET
                 detected_at = min(security_incidents.detected_at, excluded.detected_at),
                 last_detected_at = max(security_incidents.last_detected_at, excluded.last_detected_at),
                 occurrence_count = CASE
                   WHEN security_incidents.occurrence_count > 9007199254740991 - excluded.occurrence_count
                     THEN 9007199254740991
                   ELSE security_incidents.occurrence_count + excluded.occurrence_count
                 END"#,
            vec![
                SqlValue::Text(id.clone()),
                opt_text_bind(incident.trust_domain.as_deref()),
                SqlValue::Text(incident.code.clone()),
                SqlValue::Text(incident.operation.clone()),
                SqlValue::Text(incident.object_kind.clone()),
                opt_text_bind(incident.object_id.as_deref()),
                opt_text_bind(incident.organization_id.as_deref()),
                SqlValue::Text(evidence_hashes_json),
                SqlValue::Text(incident.detected_at.clone()),
                SqlValue::Text(incident.last_detected_at.clone()),
                SqlValue::Integer(incident.occurrence_count),
            ],
        )?;
        let limit = i64::try_from(MAX_SECURITY_INCIDENTS_PER_DOMAIN).unwrap_or(1_000);
        let _ = exec_sql(
            tx,
            r#"DELETE FROM "security_incidents"
               WHERE id IN (
                 SELECT id FROM "security_incidents"
                 WHERE trust_domain IS ?1
                 ORDER BY last_detected_at DESC, id DESC
                 LIMIT -1 OFFSET ?2
               )"#,
            vec![
                opt_text_bind(incident.trust_domain.as_deref()),
                SqlValue::Integer(limit),
            ],
        )?;
        let res = exec_sql(
            tx,
            r#"SELECT id, trust_domain, code, operation, object_kind, object_id,
                      organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count
               FROM "security_incidents" WHERE id = ?1"#,
            vec![SqlValue::Text(id)],
        )?;
        let Some(row) = res.rows.first() else {
            return Ok(None);
        };
        Ok(Some(SecurityIncidentRecord {
            id: req_text(row, "security_incidents", "id")?,
            trust_domain: opt_text(row, "security_incidents", "trust_domain")?,
            code: req_text(row, "security_incidents", "code")?,
            operation: req_text(row, "security_incidents", "operation")?,
            object_kind: req_text(row, "security_incidents", "object_kind")?,
            object_id: opt_text(row, "security_incidents", "object_id")?,
            organization_id: opt_text(row, "security_incidents", "organization_id")?,
            evidence_hashes_json: req_text(row, "security_incidents", "evidence_hashes")?,
            detected_at: req_text(row, "security_incidents", "detected_at")?,
            last_detected_at: req_text(row, "security_incidents", "last_detected_at")?,
            occurrence_count: req_i64(row, "security_incidents", "occurrence_count")?,
        }))
    })
}

/// Lists persisted `security_incidents` ordered newest-first (`last_detected_at DESC, id DESC`).
///
/// # Errors
/// Returns [`RepoError::Storage`] or [`RepoError::CorruptRow`].
pub fn list_security_incidents<S: StoragePort + ?Sized>(
    storage: &mut S,
    limit: usize,
) -> Result<Vec<SecurityIncidentRecord>, RepoError> {
    if limit == 0 {
        return Ok(Vec::new());
    }
    let lim = i64::try_from(limit).unwrap_or(i64::MAX);
    let res = exec_sql(
        storage,
        r#"SELECT id, trust_domain, code, operation, object_kind, object_id,
                  organization_id, evidence_hashes, detected_at, last_detected_at, occurrence_count
           FROM "security_incidents"
           ORDER BY last_detected_at DESC, id DESC
           LIMIT ?1"#,
        vec![SqlValue::Integer(lim)],
    )?;
    let table = "security_incidents";
    res.rows
        .iter()
        .map(|row| {
            Ok(SecurityIncidentRecord {
                id: req_text(row, table, "id")?,
                trust_domain: opt_text(row, table, "trust_domain")?,
                code: req_text(row, table, "code")?,
                operation: req_text(row, table, "operation")?,
                object_kind: req_text(row, table, "object_kind")?,
                object_id: opt_text(row, table, "object_id")?,
                organization_id: opt_text(row, table, "organization_id")?,
                evidence_hashes_json: req_text(row, table, "evidence_hashes")?,
                detected_at: req_text(row, table, "detected_at")?,
                last_detected_at: req_text(row, table, "last_detected_at")?,
                occurrence_count: req_i64(row, table, "occurrence_count")?,
            })
        })
        .collect()
}

/// Whether an incident of `operation` about `object_id` is on record already,
/// whatever its code.
///
/// # Errors
/// Returns [`RepoError::Storage`].
pub fn has_security_incident<S: StoragePort + ?Sized>(
    storage: &mut S,
    trust_domain: &str,
    operation: &str,
    object_id: &str,
    organization_id: &str,
) -> Result<bool, RepoError> {
    let res = exec_sql(
        storage,
        r#"SELECT 1 AS found FROM "security_incidents"
           WHERE trust_domain = ?1 AND operation = ?2 AND object_id = ?3
             AND organization_id = ?4
           LIMIT 1"#,
        [trust_domain, operation, object_id, organization_id]
            .map(|value| SqlValue::Text(value.to_owned()))
            .to_vec(),
    )?;
    Ok(!res.rows.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ground-truth vector generated by TypeScript `serializeKeyingCanonicalJson` +
    /// `JSON.stringify` + `WebCrypto` SHA-256 (`securityIncidentPersistence.ts`),
    /// exercising control chars (`\u0000`, `\u0007`, `\n`, `\t`), quotes,
    /// backslashes, integer-like keys (`"10"` before `"2"`), accented UTF-8,
    /// and an astral-plane emoji.
    #[test]
    fn derive_security_incident_id_matches_typescript_ground_truth_vector() {
        let mut evidence = BTreeMap::new();
        evidence.insert("10".to_owned(), "ten".to_owned());
        evidence.insert("2".to_owned(), "two".to_owned());
        evidence.insert(
            "ctrl\u{0007}\n\t\"\\".to_owned(),
            "caf\u{00e9} \u{1f680}\u{0000}".to_owned(),
        );
        let expected_json = r#"{"10":"ten","2":"two","ctrl\u0007\n\t\"\\":"café 🚀\u0000"}"#;
        assert_eq!(
            serialize_canonical_evidence_hashes(&evidence),
            Ok(expected_json.to_owned())
        );
        let id = derive_security_incident_id(
            Some("https://api.tearleads.test"),
            "identity_pin_mismatch",
            "verify_user",
            "user",
            Some("u-1\n\"é"),
            Some("org-1"),
            expected_json,
        );
        assert_eq!(
            id,
            "incident_v1_c6b2f10964213aadb79f1bd27240ad96e5d94887bbc926458faf57cec9f86f89"
        );
    }
}
