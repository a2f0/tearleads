//! Explicit wire-JSON parsing boundary for container mutation acknowledgements
//! and metadata-document persistence (`sync/mutations/ack_{verify,persist}.rs`).

use std::fmt;

use serde_json::Value;
use tearleads_client::repos::container_attribution::{
    VerifiedAccessEventAttributionRecord, VerifiedAccessObjectKind,
};
use tearleads_core::canonical::{StringSet, compare_canonical_strings};

use crate::sync::crypto_kek_wrap::compute_container_key_epoch_hash;
use crate::sync::document_write::{DocumentCreatePlanExpectation, verify_initial_sync_ack_json};
use crate::sync::mutations::wire_types::{
    ContainerMutationKekAck, ContainerMutationPlanHead, ContainerReciteAck,
};
use crate::sync::proj::projections_citations::{
    compute_access_manifest_bundle_digest, to_served_access_manifest_bundle,
};
use crate::sync::provenance::access_records::extract_access_event_from_bundle;
use crate::sync::{SyncError, is_sha256_hex};

/// Borrowed wire JSON view over a server container mutation / rotation / create /
/// recite acknowledgement object.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct ContainerMutationAckWire<'a>(&'a Value);

impl fmt::Debug for ContainerMutationAckWire<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ContainerMutationAckWire(..)")
    }
}

/// Borrowed wire JSON view over an array of server container mutation ack objects.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct ContainerMutationAckSliceWire<'a>(&'a [Value]);

impl fmt::Debug for ContainerMutationAckSliceWire<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ContainerMutationAckSliceWire")
            .field("len", &self.0.len())
            .finish()
    }
}

/// Borrowed wire JSON view over an authored metadata document manifest bundle.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub struct MetadataDocumentBundleWire<'a>(&'a Value);

impl fmt::Debug for MetadataDocumentBundleWire<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("MetadataDocumentBundleWire(..)")
    }
}

/// Parsed planned KEK epoch identity and commitment extracted from a
/// [`ContainerMutationPlanHead`].
pub(in crate::sync::mutations) struct ParsedPlanKeyEpoch<'a> {
    pub(in crate::sync::mutations) id: &'a str,
    pub(in crate::sync::mutations) key_epoch: u32,
    pub(in crate::sync::mutations) parent_key_epoch_id: Option<&'a str>,
    pub(in crate::sync::mutations) expected_epoch_hash: String,
}

/// Lazy wire JSON view over the `metadataDocument` half of a compound create ack.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(in crate::sync::mutations) struct MetadataDocAckWire<'a>(&'a Value);

impl<'a> MetadataDocAckWire<'a> {
    /// Parses required metadata-document acknowledgement fields after container verification.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse(
        self,
    ) -> Result<ParsedMetadataDocAckWire<'a>, SyncError> {
        let field = |k| req_str(self.0, k, "metadata document ack").map(str::to_owned);
        let (id, bundle_digest, event_hash, manifest_hash, target_hash, created_at) = (
            field("id")?,
            field("bundleDigest")?,
            field("eventHash")?,
            field("manifestHash")?,
            field("targetHash")?,
            field("createdAt")?,
        );
        let content_key_epoch =
            crate::sync::documents::document_stale_heal_parse::req_positive_u32(
                self.0,
                "contentKeyEpoch",
                "metadata document ack missing contentKeyEpoch",
                "metadata contentKeyEpoch exceeds u32",
            )?;
        Ok(ParsedMetadataDocAckWire {
            id,
            bundle_digest,
            content_key_epoch,
            event_hash,
            manifest_hash,
            target_hash,
            created_at,
            raw: self.0,
        })
    }
}

/// Parsed metadata-document half of a compound container+metadata create ack.
pub(in crate::sync::mutations) struct ParsedMetadataDocAckWire<'a> {
    pub(in crate::sync::mutations) id: String,
    pub(in crate::sync::mutations) bundle_digest: String,
    pub(in crate::sync::mutations) content_key_epoch: u32,
    pub(in crate::sync::mutations) event_hash: String,
    pub(in crate::sync::mutations) manifest_hash: String,
    pub(in crate::sync::mutations) target_hash: String,
    pub(in crate::sync::mutations) created_at: String,
    raw: &'a Value,
}

impl ParsedMetadataDocAckWire<'_> {
    /// Verifies the optional `initialSync` object against `expected`.
    #[inline(never)]
    pub(in crate::sync::mutations) fn verify_initial_sync(
        &self,
        expected: &DocumentCreatePlanExpectation<'_>,
    ) -> Result<(Option<String>, Option<String>), SyncError> {
        if let Some(seed) = self.raw.get("initialSync").and_then(Value::as_object) {
            verify_initial_sync_ack_json(seed, expected)
        } else if expected.expected_seed_update_id.is_some() {
            Err(SyncError::protocol(
                "metadata document create ack missing expected initialSync",
            ))
        } else {
            Ok((None, None))
        }
    }
}

impl<'a> ContainerMutationAckWire<'a> {
    /// Wraps a decoded wire JSON acknowledgement object.
    #[must_use]
    pub const fn from_wire(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Reads optional non-empty `containerId`.
    #[must_use]
    pub(in crate::sync::mutations) fn container_id(self) -> Option<&'a str> {
        self.0
            .get("containerId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    }

    /// Parses the shared manifest-mutation acknowledgement envelope fields.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_base(
        self,
        label: &str,
    ) -> Result<ContainerReciteAck, SyncError> {
        parse_manifest_mutation_base(self.0, label)
    }

    /// Parses the required `containerKek` object inside a mutation response.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_kek(
        self,
    ) -> Result<ContainerMutationKekAck, SyncError> {
        let kek_val = self.0.get("containerKek").ok_or_else(|| {
            SyncError::protocol("container mutation response missing containerKek")
        })?;
        parse_kek_ack(kek_val)
    }

    /// Returns the `containerRekeys` slice inside a rotation response (empty if absent).
    #[must_use]
    pub(in crate::sync::mutations) fn carried_rekeys(self) -> ContainerMutationAckSliceWire<'a> {
        let slice = self
            .0
            .get("containerRekeys")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        ContainerMutationAckSliceWire(slice)
    }

    /// Splits the `(container, metadataDocument)` halves of a compound create ack
    /// without eagerly parsing metadata fields before container crypto checks.
    #[inline(never)]
    pub(in crate::sync::mutations) fn parse_create_parts(
        self,
    ) -> Result<(Self, MetadataDocAckWire<'a>), SyncError> {
        let ctr_resp = self
            .0
            .get("container")
            .ok_or_else(|| SyncError::protocol("container create response missing container"))?;
        let meta_resp = self.0.get("metadataDocument").ok_or_else(|| {
            SyncError::protocol("container create response missing metadataDocument")
        })?;
        Ok((Self(ctr_resp), MetadataDocAckWire(meta_resp)))
    }
}

impl<'a> ContainerMutationAckSliceWire<'a> {
    /// Wraps a decoded slice of wire acknowledgement objects.
    #[must_use]
    pub const fn from_wire(items: &'a [Value]) -> Self {
        Self(items)
    }

    #[must_use]
    pub(in crate::sync::mutations) const fn len(self) -> usize {
        self.0.len()
    }

    #[must_use]
    pub(in crate::sync::mutations) fn get(
        self,
        index: usize,
    ) -> Option<ContainerMutationAckWire<'a>> {
        self.0.get(index).map(ContainerMutationAckWire)
    }

    pub(in crate::sync::mutations) fn iter(
        self,
    ) -> std::iter::Map<std::slice::Iter<'a, Value>, fn(&'a Value) -> ContainerMutationAckWire<'a>>
    {
        self.0.iter().map(ContainerMutationAckWire)
    }
}

impl<'a> MetadataDocumentBundleWire<'a> {
    /// Wraps an authored metadata document access-manifest bundle JSON value.
    #[must_use]
    pub const fn from_wire(bundle: &'a Value) -> Self {
        Self(bundle)
    }

    /// Converts the bundle into its served form, canonical digest, and JSON text.
    #[inline(never)]
    pub(in crate::sync::mutations) fn to_served_digest_and_json(
        self,
    ) -> Result<(String, String), SyncError> {
        let served = to_served_access_manifest_bundle(self.0)?;
        let digest = compute_access_manifest_bundle_digest(&served)?;
        let json = serde_json::to_string(&served).map_err(|err| {
            SyncError::Protocol(format!("failed to serialize metadata bundle: {err}"))
        })?;
        Ok((digest, json))
    }

    /// Extracts the verified attribution record for this metadata document bundle.
    #[must_use]
    pub(in crate::sync::mutations) fn extract_access_event(
        self,
    ) -> Option<VerifiedAccessEventAttributionRecord> {
        extract_access_event_from_bundle(self.0, VerifiedAccessObjectKind::Document)
    }
}

/// Parses and hashes the planned `keyEpoch` object from `plan`.
#[inline(never)]
pub(in crate::sync::mutations) fn parse_plan_key_epoch(
    plan: &ContainerMutationPlanHead,
) -> Result<ParsedPlanKeyEpoch<'_>, SyncError> {
    let key_epoch = plan
        .key_epoch
        .as_ref()
        .ok_or_else(|| SyncError::protocol("container mutation plan missing keyEpoch"))?;
    let id = req_str(key_epoch, "id", "plan keyEpoch")?;
    let key_epoch_num = u32::try_from(
        key_epoch
            .get("keyEpoch")
            .and_then(Value::as_u64)
            .ok_or_else(|| SyncError::protocol("plan keyEpoch missing keyEpoch"))?,
    )
    .map_err(|_| SyncError::protocol("plan keyEpoch exceeds u32"))?;
    let parent_key_epoch_id = key_epoch
        .get("parentContainerKeyEpochId")
        .and_then(Value::as_str);
    let expected_epoch_hash = compute_container_key_epoch_hash(key_epoch)?;
    Ok(ParsedPlanKeyEpoch {
        id,
        key_epoch: key_epoch_num,
        parent_key_epoch_id,
        expected_epoch_hash,
    })
}

/// Extracts and canonically sorts recipient target JSON entries from `wraps`,
/// refusing duplicate `(recipientKind, recipientId, recipientKeyEpochId)` keys.
#[inline(never)]
pub(in crate::sync::mutations) fn expected_targets_json(
    wraps: &[Value],
) -> Result<Vec<Value>, SyncError> {
    let mut rows: Vec<((String, String, String), Value)> = Vec::with_capacity(wraps.len());
    let mut seen: StringSet = StringSet::new();
    for wrap in wraps {
        let kind = req_str(wrap, "recipientKind", "wrap")?;
        let rid = req_str(wrap, "recipientId", "wrap")?;
        let ep_id = req_str(wrap, "recipientKeyEpochId", "wrap")?;
        let fp = req_str(wrap, "recipientKeyFingerprint", "wrap")?;
        if !seen.insert(format!("{kind}\0{rid}\0{ep_id}")) {
            return Err(SyncError::Protocol(format!(
                "duplicate wrap target {kind}/{rid}/{ep_id}"
            )));
        }
        let key = (kind.to_owned(), rid.to_owned(), ep_id.to_owned());
        rows.push((
            key,
            crate::json_obj! {
                "recipientKind": kind,
                "recipientId": rid,
                "recipientKeyEpochId": ep_id,
                "recipientKeyFingerprint": fp,
            },
        ));
    }
    tearleads_core::canonical::sort_stable_by(&mut rows, |(a, _), (b, _)| {
        compare_canonical_strings(&a.0, &b.0)
            .then_with(|| compare_canonical_strings(&a.1, &b.1))
            .then_with(|| compare_canonical_strings(&a.2, &b.2))
    });
    Ok(rows.into_iter().map(|(_, v)| v).collect())
}

fn parse_manifest_mutation_base(
    resp: &Value,
    label: &str,
) -> Result<ContainerReciteAck, SyncError> {
    let bundle_digest = req_str(resp, "bundleDigest", label)?.to_owned();
    if !is_sha256_hex(&bundle_digest) {
        return Err(SyncError::Protocol(format!("{label} invalid bundleDigest")));
    }
    let head = resp
        .get("manifestHead")
        .and_then(Value::as_object)
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing manifestHead")))?;
    let manifest_epoch = head
        .get("epoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::Protocol(format!("{label} invalid manifestHead.epoch")))?;
    let manifest_hash = head
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|s| is_sha256_hex(s))
        .ok_or_else(|| SyncError::Protocol(format!("{label} invalid manifestHead.manifestHash")))?
        .to_owned();
    let parent_id = match resp.get("parentId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err(SyncError::Protocol(format!("{label} invalid parentId"))),
    };
    let system_slot = match resp.get("systemSlot") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => return Err(SyncError::Protocol(format!("{label} invalid systemSlot"))),
    };
    Ok(ContainerReciteAck {
        bundle_digest,
        container_id: req_str(resp, "containerId", label)?.to_owned(),
        organization_id: req_str(resp, "organizationId", label)?.to_owned(),
        parent_id,
        system_slot,
        manifest_epoch,
        manifest_hash,
        event_hash: req_str(resp, "eventHash", label)?.to_owned(),
        created_at: req_str(resp, "createdAt", label)?.to_owned(),
        updated_at: req_str(resp, "updatedAt", label)?.to_owned(),
    })
}

fn parse_kek_ack(val: &Value) -> Result<ContainerMutationKekAck, SyncError> {
    let ep_u64 = val
        .get("containerKeyEpoch")
        .and_then(Value::as_u64)
        .filter(|&e| e >= 1)
        .ok_or_else(|| SyncError::protocol("containerKek missing positive containerKeyEpoch"))?;
    let container_key_epoch = u32::try_from(ep_u64)
        .map_err(|_| SyncError::protocol("containerKek containerKeyEpoch exceeds u32"))?;
    let keyring_hash = match val.get("keyringHash") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol("containerKek invalid keyringHash"));
        }
    };
    if keyring_hash.is_none() != (container_key_epoch == 1) {
        return Err(SyncError::protocol(
            "containerKek keyringHash must be null exactly at epoch 1",
        ));
    }
    let parent_container_key_epoch_id = match val.get("parentContainerKeyEpochId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => {
            return Err(SyncError::protocol(
                "containerKek invalid parentContainerKeyEpochId",
            ));
        }
    };
    let field = |k| req_str(val, k, "containerKek").map(str::to_owned);
    Ok(ContainerMutationKekAck {
        container_key_epoch,
        container_key_epoch_id: field("containerKeyEpochId")?,
        key_epoch_hash: field("keyEpochHash")?,
        keyring_hash,
        key_target_hash: field("keyTargetHash")?,
        parent_container_key_epoch_id,
    })
}

#[inline(never)]
pub(in crate::sync::mutations) fn req_str<'a>(
    val: &'a Value,
    field: &str,
    label: &str,
) -> Result<&'a str, SyncError> {
    match val.get(field).and_then(Value::as_str) {
        Some(s) if !s.is_empty() => Ok(s),
        _ => Err(SyncError::Protocol(format!("{label} missing {field}"))),
    }
}
