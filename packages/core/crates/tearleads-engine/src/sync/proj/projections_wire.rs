//! Batch response decoders for `POST /containers/writer-projections/query`
//! and `POST /documents/writer-projections/query`.
//!
//! Matches `packages/validators/src/response/writerProjectionQuery.ts` and
//! `writerProjectionWire.ts`.

use std::collections::BTreeMap;

use serde_json::{Map, Value};
use tearleads_core::canonical::StringSet;

use crate::sync::placements::held_placements::KNOWN_HOLDS;
use crate::sync::proj::projections_bundle_parse::parse_batch_failure;
pub use crate::sync::proj::projections_citations::{
    DecodedContainerProjectionBatch, DecodedContainerProjectionItem,
    DecodedDocumentProjectionBatch, DecodedDocumentProjectionItem, DecodedProjectionBatch,
    HeldProjectionCitations, MAX_WRITER_PROJECTION_BATCH_ITEMS,
    MAX_WRITER_PROJECTION_KNOWN_DIRECTORY_HINTS, MAX_WRITER_PROJECTION_KNOWN_MANIFEST_HINTS,
    ProjectionBatchFailure, UsedHeldCitations, complete_served_access_manifest_bundle,
    compute_access_manifest_bundle_digest, compute_container_kek_level_digest,
    to_served_access_manifest_bundle,
};
use crate::sync::projections::deletion::decode_deletion;
use crate::sync::transport::fields_parse::{req_array, req_object, req_str, req_value};
use crate::sync::{SyncError, is_sha256_hex};

const BATCH: &str = "projection batch";
const PATH: &str = "container keying path";

/// What the results of an answer refer to: the bundles and the policy evidence
/// in the answer, and what this device holds from earlier answers.
pub(in crate::sync) struct BatchEvidence<'a> {
    resp: &'a Value,
    bundles: BTreeMap<String, Value>,
    held: &'a HeldProjectionCitations,
    used: UsedHeldCitations,
}

impl<'a> BatchEvidence<'a> {
    fn read(resp: &'a Value, held: &'a HeldProjectionCitations) -> Result<Self, SyncError> {
        let served = req_object(resp, "bundles", BATCH)?;
        let omitted = req_array(resp, "omittedBundles", BATCH)?;
        let mut used = UsedHeldCitations::default();
        let mut bundles = BTreeMap::new();
        for (hash, bundle) in served {
            if !is_sha256_hex(hash) {
                return Err(SyncError::Protocol(format!(
                    "projection bundle key is not valid sha256 hex: {hash}"
                )));
            }
            let completed = complete_served_access_manifest_bundle(bundle)?;
            if completed.get("manifestHash").and_then(Value::as_str) != Some(hash.as_str()) {
                return Err(SyncError::protocol(
                    "served bundle manifestHash disagrees with bundles map key",
                ));
            }
            let _ = bundles.insert(hash.clone(), completed);
        }
        for entry in omitted {
            let hash = entry
                .as_str()
                .ok_or_else(|| SyncError::protocol("omittedBundles entry must be a string"))?;
            if bundles.contains_key(hash) {
                return Err(SyncError::protocol(
                    "omittedBundles overlaps served bundles",
                ));
            }
            let held_bundle = held.bundles.get(hash).ok_or_else(|| {
                SyncError::Protocol(format!(
                    "server omitted unheld manifest bundle citation {hash}"
                ))
            })?;
            if held_bundle.get("manifestHash").and_then(Value::as_str) != Some(hash) {
                return Err(SyncError::Protocol(format!(
                    "held manifest bundle citation {hash} has mismatched manifestHash"
                )));
            }
            let completed = complete_served_access_manifest_bundle(held_bundle)?;
            used.bundle_hashes.insert(hash.to_owned());
            let _ = bundles.insert(hash.to_owned(), completed);
        }
        Ok(Self {
            resp,
            bundles,
            held,
            used,
        })
    }

    /// The bundle that `hash` stands for.
    fn bundle(&self, hash: &Value) -> Result<Value, SyncError> {
        let hash = hash
            .as_str()
            .ok_or_else(|| SyncError::protocol("manifest reference must be a hash string"))?;
        self.bundles.get(hash).cloned().ok_or_else(|| {
            SyncError::Protocol(format!("manifest {hash} is cited without a bundle"))
        })
    }

    /// The bundles that the array `hashes` stands for.
    pub(in crate::sync) fn bundles(&self, hashes: &Value, label: &str) -> Result<Value, SyncError> {
        let hashes = hashes
            .as_array()
            .ok_or_else(|| SyncError::Protocol(format!("{label} must be an array")))?;
        let bundles: Result<_, _> = hashes.iter().map(|hash| self.bundle(hash)).collect();
        bundles.map(Value::Array)
    }

    /// The policy evidence for an organization, with the payloads that the server left out.
    pub(in crate::sync) fn policy_evidence(&mut self, org_id: &str) -> Result<Value, SyncError> {
        let by_organization = req_value(self.resp, "policyEvidenceByOrganization", BATCH)?;
        let mut evidence = req_object(
            by_organization,
            org_id,
            "projection batch policyEvidenceByOrganization",
        )?
        .clone();
        if let Some(Value::Array(payloads)) = evidence.get_mut("organizationPayloads") {
            for entry in payloads {
                let entry = entry.as_object_mut().ok_or_else(|| {
                    SyncError::protocol("organizationPayloads entry must be an object")
                })?;
                if !entry.get("payload").is_none_or(Value::is_null) {
                    continue;
                }
                let state_hash = entry
                    .get("reference")
                    .and_then(|r| r.get("stateHash"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        SyncError::protocol(
                            "omitted organizationPayload missing reference.stateHash",
                        )
                    })?;
                let payload = self.held.directories.get(state_hash).ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "server omitted unheld directory payload citation {state_hash}"
                    ))
                })?;
                let used = &mut self.used.directory_state_hashes;
                used.insert(state_hash.to_owned());
                entry.insert("payload".to_owned(), payload.clone());
            }
        }
        Ok(Value::Object(evidence))
    }

    /// A path of folders with their keys.
    fn keying_path(&mut self, wire: &Value) -> Result<Map<String, Value>, SyncError> {
        let path = req_value(wire, "path", PATH)?;
        let keks = req_array(wire, "containerKeks", PATH)?;
        let length = path.as_array().map_or(0, Vec::len);
        if length == 0 || length != keks.len() {
            return Err(SyncError::protocol(
                "container KEK count must match the length of a non-empty manifest path",
            ));
        }
        let path = self.bundles(path, "path")?;
        let keks: Result<_, _> = keks.iter().map(|kek| self.kek_level(kek)).collect();

        let mut out = wire.as_object().cloned().unwrap_or_default();
        // Only document projections carry `documentManifest`; strip any server-injected
        // copy on container projections so container verification never reads document fields.
        let _ = out.remove("documentManifest");
        out.insert("path".to_owned(), path);
        out.insert("containerKeks".to_owned(), Value::Array(keks?));
        Ok(out)
    }

    /// One folder's key on a path. The server may cite one that this device holds.
    fn kek_level(&mut self, wire: &Value) -> Result<Value, SyncError> {
        let history = req_value(wire, "containerManifestHistory", "KEK level")?;
        let history = self.bundles(history, "containerManifestHistory")?;
        let fields = wire
            .as_object()
            .ok_or_else(|| SyncError::protocol("containerKeks entry must be an object"))?;
        let mut level = match fields.get("levelDigest").and_then(Value::as_str) {
            None => fields.clone(),
            Some(_) if fields.len() != 2 => {
                return Err(SyncError::protocol(
                    "cited KEK level must contain only levelDigest and containerManifestHistory",
                ));
            }
            Some(digest) => {
                let held = self.held.kek_levels.get(digest).and_then(Value::as_object);
                let held = held.ok_or_else(|| {
                    SyncError::Protocol(format!(
                        "server cited unheld container KEK level digest {digest}"
                    ))
                })?;
                self.used.kek_level_digests.insert(digest.to_owned());
                held.clone()
            }
        };
        level.insert("containerManifestHistory".to_owned(), history);
        Ok(Value::Object(level))
    }

    /// A document with the bundles that its fields cite.
    fn document(&self, wire: &Value) -> Result<Map<String, Value>, SyncError> {
        const DOCUMENT: &str = "document projection";
        let mut out = wire.as_object().cloned().unwrap_or_default();
        // This device notes there what the head answers.
        let _ = out.remove(KNOWN_HOLDS);
        let manifest = req_value(wire, "documentManifest", DOCUMENT)?;
        out.insert("documentManifest".to_owned(), self.bundle(manifest)?);
        for field in [
            "documentManifestHistory",
            "documentContainerManifestHistory",
        ] {
            let history = req_value(wire, field, DOCUMENT)?;
            out.insert(field.to_owned(), self.bundles(history, field)?);
        }
        let paths = req_array(wire, "documentManifestContainerPaths", DOCUMENT)?.iter();
        let paths: Result<_, _> = paths
            .map(|path| self.bundles(path, "documentManifestContainerPaths[]"))
            .collect();
        out.insert(
            "documentManifestContainerPaths".to_owned(),
            Value::Array(paths?),
        );
        Ok(out)
    }

    /// A document with the folders that let the caller read it.
    fn document_with_paths(&mut self, wire: &Value) -> Result<Map<String, Value>, SyncError> {
        let mut out = self.document(wire)?;
        let paths = req_array(wire, "authorizingContainerPaths", "document projection")?;
        if paths.is_empty() {
            return Err(SyncError::protocol(
                "document projection missing non-empty authorizingContainerPaths",
            ));
        }
        let paths: Result<_, _> = paths
            .iter()
            .map(|path| self.keying_path(path).map(Value::Object))
            .collect();
        out.insert("authorizingContainerPaths".to_owned(), Value::Array(paths?));
        if let Some(Value::Array(public)) = out.get_mut("linkedContainerPublicPaths") {
            for entry in public {
                let path = req_value(entry, "path", "linkedContainerPublicPaths entry")?;
                let path = self.bundles(path, "linkedContainerPublicPaths[].path")?;
                if let Some(entry) = entry.as_object_mut() {
                    entry.insert("path".to_owned(), path);
                }
            }
        }
        Ok(out)
    }
}

/// What a query calls the objects that it asks for.
struct BatchKind {
    label: &'static str,
    id_field: &'static str,
}

/// The answer for one of the requested objects.
enum Answer<'a> {
    Projection {
        wire: &'a Value,
        organization_id: &'a str,
    },
    Failure(ProjectionBatchFailure),
}

/// Reads each result of an answer with `decode`, which also gets the whole result.
/// The answer has to contain every requested object exactly once.
fn decode_batch<'a, T>(
    resp: &'a Value,
    expected_ids: &[String],
    held: &'a HeldProjectionCitations,
    BatchKind { label, id_field }: BatchKind,
    mut decode: impl FnMut(
        &mut BatchEvidence<'a>,
        String,
        Answer<'a>,
        &'a Value,
    ) -> Result<T, SyncError>,
) -> Result<DecodedProjectionBatch<T>, SyncError> {
    if expected_ids.is_empty() || expected_ids.len() > MAX_WRITER_PROJECTION_BATCH_ITEMS {
        return Err(SyncError::Protocol(format!(
            "{label} expected IDs must be 1..={MAX_WRITER_PROJECTION_BATCH_ITEMS}"
        )));
    }
    let expected = StringSet::from_iter(expected_ids.iter().cloned());
    let mut evidence = BatchEvidence::read(resp, held)?;
    let results = req_array(resp, "results", label)?;
    if results.len() > MAX_WRITER_PROJECTION_BATCH_ITEMS {
        return Err(SyncError::Protocol(format!("{label} has too many results")));
    }
    let mut seen = StringSet::new();
    let mut decoded = Vec::with_capacity(results.len());
    for result in results {
        let id = req_str(result, id_field, label)?;
        if !expected.contains(id) {
            return Err(SyncError::Protocol(format!(
                "unexpected {id_field} in {label} batch: {id}"
            )));
        }
        if !seen.insert(id.to_owned()) {
            return Err(SyncError::Protocol(format!(
                "duplicate {id_field} in {label} batch: {id}"
            )));
        }
        let answer = if let Some(failure) = result.get("failure") {
            Answer::Failure(parse_batch_failure(failure, label)?)
        } else {
            let wire = req_value(result, "projection", label)?;
            if wire.get(id_field).and_then(Value::as_str) != Some(id) {
                return Err(SyncError::Protocol(format!(
                    "projection.{id_field} disagrees with result {id_field}"
                )));
            }
            Answer::Projection {
                wire,
                organization_id: req_str(wire, "organizationId", label)?,
            }
        };
        decoded.push(decode(&mut evidence, id.to_owned(), answer, result)?);
    }
    if seen.len() != expected.len() {
        return Err(SyncError::Protocol(format!(
            "{label} batch omitted a requested {id_field}"
        )));
    }
    Ok(DecodedProjectionBatch {
        results: decoded,
        used_citations: evidence.used,
    })
}

/// Decodes a `POST /containers/writer-projections/query` wire response into full
/// verified-shape projection objects, enforcing uniqueness, ID consistency,
/// bundle completion, and strict held-citation lookup.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on malformed response or unheld citation.
pub fn decode_container_writer_projections_batch(
    resp: &Value,
    expected_container_ids: &[String],
    held: &HeldProjectionCitations,
) -> Result<DecodedContainerProjectionBatch, SyncError> {
    let kind = BatchKind {
        label: "container projection",
        id_field: "containerId",
    };
    decode_batch(
        resp,
        expected_container_ids,
        held,
        kind,
        |evidence, container_id, answer, result| {
            let (wire, organization_id) = match answer {
                Answer::Projection {
                    wire,
                    organization_id,
                } => (wire, organization_id),
                Answer::Failure(failure) => {
                    let deletion = result.get("deletion");
                    let deletion =
                        deletion.map(|proof| decode_deletion(&container_id, proof, evidence));
                    return Ok(DecodedContainerProjectionItem::Failure {
                        deletion: deletion.transpose()?,
                        container_id,
                        failure,
                    });
                }
            };
            let mut projection = evidence.keying_path(wire)?;
            projection.insert(
                "policyEvidence".to_owned(),
                evidence.policy_evidence(organization_id)?,
            );
            let document = result.get("metadataDocument");
            let failure = result.get("metadataDocumentFailure");
            if document.is_some() && failure.is_some() {
                return Err(SyncError::protocol(
                    "result cannot carry both metadataDocument and metadataDocumentFailure",
                ));
            }
            let document = document.filter(|document| document.is_object());
            let document = document.map(|document| evidence.document(document).map(Value::Object));
            let failure = failure.map(|failure| parse_batch_failure(failure, "metadata document"));
            Ok(DecodedContainerProjectionItem::Projection {
                container_id,
                projection: Value::Object(projection),
                metadata_document: document.transpose()?,
                metadata_document_failure: failure.transpose()?,
            })
        },
    )
}

/// Decodes a `POST /documents/writer-projections/query` wire response into full
/// verified-shape document projection objects.
///
/// # Errors
/// Returns [`SyncError::Protocol`] on malformed response or unheld citation.
pub fn decode_document_writer_projections_batch(
    resp: &Value,
    expected_document_ids: &[String],
    held: &HeldProjectionCitations,
) -> Result<DecodedDocumentProjectionBatch, SyncError> {
    let kind = BatchKind {
        label: "document projection",
        id_field: "documentId",
    };
    decode_batch(
        resp,
        expected_document_ids,
        held,
        kind,
        |evidence, document_id, answer, _| match answer {
            Answer::Failure(failure) => Ok(DecodedDocumentProjectionItem::Failure {
                document_id,
                failure,
            }),
            Answer::Projection {
                wire,
                organization_id,
            } => {
                let mut projection = evidence.document_with_paths(wire)?;
                projection.insert(
                    "policyEvidence".to_owned(),
                    evidence.policy_evidence(organization_id)?,
                );
                Ok(DecodedDocumentProjectionItem::Projection {
                    document_id,
                    projection: Value::Object(projection),
                })
            }
        },
    )
}
