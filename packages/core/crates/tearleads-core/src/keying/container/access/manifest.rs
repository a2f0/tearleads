//! Access manifests: `normalizeAccessManifest`, `computeAccessManifestHash`,
//! `verifyAccessManifest`, and `verifyAccessManifestSnapshot` of
//! `@tearleads/crypto`.

use super::checkpoint::{
    AccessManifestCheckpointPath, AccessManifestLink, check_access_manifest_local_checkpoint,
};
use super::cited::Cited;
use super::principal::{ReferencedPrincipalHead, normalize_referenced_principal_heads};
use crate::canonical::KeyingHashDomain;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::enums::{AccessObjectKind, normalize_access_object_kind};
use crate::keying::reader::{
    assert_exact_keys, read_hash_string, read_nullable_hash_string, read_positive_integer,
    read_string, read_version,
};
use crate::keying::{
    Draft, JsString, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, domain_frame,
    refuse,
};

const LABEL: &str = "access manifest";

/// A manifest's `referencedUserDeviceHeads` as the user device verifier
/// normalized them. Those heads are that verifier's to read, so a manifest's
/// normalizer is handed what it answered.
#[derive(Debug, Clone)]
pub enum UserDeviceHeads<'t> {
    /// The normalized heads, in canonical order.
    Normalized(Draft<'t>),
    /// The refusal the heads got, which the manifest gets where the
    /// TypeScript reads them: after its principal heads and before its
    /// `keyTargetHash`.
    Refused(KeyingRefusal),
}

/// What an access event left its object's access as.
#[derive(Debug, Clone)]
pub struct AccessManifest<'t> {
    /// The kind of object.
    pub object_kind: AccessObjectKind,
    /// The object.
    pub object_id: JsString<'t>,
    /// The organization the object belongs to.
    pub organization_id: JsString<'t>,
    /// How many manifests the object has had, this one included.
    pub epoch: f64,
    /// The manifest this one follows, or `None` for an object's first.
    pub previous_manifest_hash: Option<&'t str>,
    /// The event that made this manifest.
    pub event_hash: &'t str,
    /// The hash of where the object sits.
    pub structural_hash: &'t str,
    /// The root of the object's direct grants.
    pub grant_root: &'t str,
    /// The principal policy heads the manifest cites, in canonical order.
    pub referenced_principal_heads: Vec<ReferencedPrincipalHead<'t>>,
    /// The user device heads the manifest cites, normalized.
    pub referenced_user_device_heads: Draft<'t>,
    /// The hash of the object's key targets.
    pub key_target_hash: &'t str,
}

impl<'t> AccessManifest<'t> {
    /// `normalizeAccessManifest`: the manifest `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a manifest requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(
        value: JsValue<'t>,
        user_device_heads: UserDeviceHeads<'t>,
    ) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "epoch",
                "eventHash",
                "grantRoot",
                "keyTargetHash",
                "objectId",
                "objectKind",
                "organizationId",
                "previousManifestHash",
                "referencedPrincipalHeads",
                "referencedUserDeviceHeads",
                "structuralHash",
                "version",
            ],
            LABEL,
        )?;
        let Some(principal_heads) = record.get("referencedPrincipalHeads").as_array() else {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "access manifest.referencedPrincipalHeads must be an array",
            );
        };
        if record.get("referencedUserDeviceHeads").as_array().is_none() {
            return refuse(
                KeyingVerificationCode::InvalidShape,
                "access manifest.referencedUserDeviceHeads must be an array",
            );
        }
        read_version(record, LABEL)?;
        Ok(Self {
            object_kind: normalize_access_object_kind(record.get("objectKind"), LABEL)?,
            object_id: read_string(record, "objectId", LABEL)?,
            organization_id: read_string(record, "organizationId", LABEL)?,
            epoch: read_positive_integer(record, "epoch", LABEL)?,
            previous_manifest_hash: read_nullable_hash_string(
                record,
                "previousManifestHash",
                LABEL,
            )?,
            event_hash: read_hash_string(record, "eventHash", LABEL)?,
            structural_hash: read_hash_string(record, "structuralHash", LABEL)?,
            grant_root: read_hash_string(record, "grantRoot", LABEL)?,
            referenced_principal_heads: normalize_referenced_principal_heads(
                principal_heads.iter(),
            )?,
            referenced_user_device_heads: match user_device_heads {
                UserDeviceHeads::Normalized(heads) => heads,
                UserDeviceHeads::Refused(refusal) => return Err(refusal),
            },
            key_target_hash: read_hash_string(record, "keyTargetHash", LABEL)?,
        })
    }

    /// The manifest as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        let principal_heads: Vec<Draft<'t>> = self
            .referenced_principal_heads
            .iter()
            .map(ReferencedPrincipalHead::draft)
            .collect();
        Draft::object([
            ("version", 1_u32.into()),
            ("objectKind", self.object_kind.as_str().into()),
            ("objectId", self.object_id.into()),
            ("organizationId", self.organization_id.into()),
            ("epoch", self.epoch.into()),
            ("previousManifestHash", self.previous_manifest_hash.into()),
            ("eventHash", self.event_hash.into()),
            ("structuralHash", self.structural_hash.into()),
            ("grantRoot", self.grant_root.into()),
            ("referencedPrincipalHeads", Draft::Array(principal_heads)),
            (
                "referencedUserDeviceHeads",
                self.referenced_user_device_heads.clone(),
            ),
            ("keyTargetHash", self.key_target_hash.into()),
        ])
    }
}

/// A normalized manifest and its hash.
#[derive(Debug, Clone)]
pub struct HashedAccessManifest<'t> {
    /// The manifest.
    pub manifest: AccessManifest<'t>,
    /// `computeAccessManifestHash` of it.
    pub manifest_hash: [u8; 32],
}

impl HashedAccessManifest<'_> {
    /// The manifest as a checkpoint check reads it. `manifest_hash_hex` is
    /// [`Self::manifest_hash`] in lowercase hex.
    #[must_use]
    pub fn link<'e>(&'e self, manifest_hash_hex: &'e str) -> AccessManifestLink<'e> {
        AccessManifestLink {
            object_kind: Cited::Text(self.manifest.object_kind.as_str()),
            object_id: Cited::Text(self.manifest.object_id.as_str()),
            organization_id: Cited::Text(self.manifest.organization_id.as_str()),
            epoch: Some(self.manifest.epoch),
            manifest_hash: Cited::Text(manifest_hash_hex),
            previous_manifest_hash: Cited::nullable(self.manifest.previous_manifest_hash),
        }
    }
}

/// `computeAccessManifestHash`: the hash of a normalized manifest.
///
/// `detached` is the hash of a manifest too long to cross into the core
/// whole: its caller computed it in pieces over everything the core
/// normalized, and `manifest` holds the fields that crossed, with no heads.
/// Those fields are held to what canonical JSON can say either way.
///
/// # Errors
///
/// The serializer's refusal of an id that is not well-formed Unicode.
pub fn hash_access_manifest(
    manifest: AccessManifest<'_>,
    detached: Option<[u8; 32]>,
) -> KeyingResult<HashedAccessManifest<'_>> {
    let frame = domain_frame(KeyingHashDomain::AccessManifest, manifest.draft())?;
    Ok(HashedAccessManifest {
        manifest,
        manifest_hash: detached.unwrap_or_else(|| sha256_bytes(&frame)),
    })
}

/// `verifyAccessManifestSnapshot`: holds a manifest to the hash its caller
/// expects.
///
/// # Errors
///
/// `hash_mismatch` unless `expected_manifest_hash` is the manifest's hash.
pub fn verify_access_manifest_snapshot(
    manifest: &HashedAccessManifest<'_>,
    expected_manifest_hash: Cited<'_>,
) -> KeyingResult<()> {
    if !expected_manifest_hash.is(encode_lower_hex(&manifest.manifest_hash).as_str()) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "access manifest snapshot hash does not match expected hash",
        );
    }
    Ok(())
}

/// What a manifest's verifier reads of the verified event the manifest
/// follows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessEventEvidence<'e> {
    /// The event's hash.
    pub event_hash: Cited<'e>,
    /// The kind of object the event is about.
    pub object_kind: Cited<'e>,
    /// The object.
    pub object_id: Cited<'e>,
    /// The organization the object belongs to.
    pub organization_id: Cited<'e>,
    /// The manifest the event follows.
    pub previous_manifest_hash: Cited<'e>,
}

/// The object a caller expects a manifest to be of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExpectedAccessObject<'e> {
    /// The kind of object.
    pub object_kind: Cited<'e>,
    /// The object.
    pub object_id: Cited<'e>,
}

/// What a caller holds a manifest to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessManifestExpectations<'e> {
    /// The hash the manifest must have.
    pub expected_manifest_hash: Cited<'e>,
    /// The verified event the manifest follows.
    pub event: AccessEventEvidence<'e>,
    /// The object the manifest must be of, if the caller expects one.
    pub expected_object: Option<ExpectedAccessObject<'e>>,
    /// The manifest this one must follow, if the caller expects one.
    pub expected_previous_manifest_hash: Option<Cited<'e>>,
}

/// `verifyAccessManifest`: holds a normalized manifest to its expected hash,
/// to the verified event it follows, and, with `checkpoint`, to the last
/// manifest of its object that this device accepted.
///
/// # Errors
///
/// The first refusal the TypeScript gives, in its order: the manifest's hash,
/// its event, its object, its predecessor, then its checkpoint.
pub fn verify_access_manifest(
    manifest: &HashedAccessManifest<'_>,
    expectations: &AccessManifestExpectations<'_>,
    checkpoint: Option<&AccessManifestCheckpointPath<'_, '_>>,
) -> KeyingResult<()> {
    let HashedAccessManifest {
        manifest: normalized,
        manifest_hash,
    } = manifest;
    let manifest_hash_hex = encode_lower_hex(manifest_hash);
    let AccessManifestExpectations {
        expected_manifest_hash,
        event,
        expected_object,
        expected_previous_manifest_hash,
    } = expectations;
    if !expected_manifest_hash.is(manifest_hash_hex.as_str()) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "access manifest hash does not match expected hash",
        );
    }
    if !event.event_hash.is(normalized.event_hash) {
        return refuse(
            KeyingVerificationCode::HashMismatch,
            "access manifest event hash does not match verified event",
        );
    }
    if !event.object_kind.is(normalized.object_kind.as_str())
        || !event.object_id.is(normalized.object_id)
        || !event.organization_id.is(normalized.organization_id)
    {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "access manifest object does not match verified event",
        );
    }
    if !event
        .previous_manifest_hash
        .is_nullable(normalized.previous_manifest_hash)
    {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "access manifest predecessor does not match verified event",
        );
    }
    if expected_previous_manifest_hash
        .is_some_and(|expected| !expected.is_nullable(normalized.previous_manifest_hash))
    {
        return refuse(
            KeyingVerificationCode::StalePredecessor,
            "access manifest predecessor does not match expected predecessor",
        );
    }
    if expected_object.is_some_and(|expected| {
        !expected.object_kind.is(normalized.object_kind.as_str())
            || !expected.object_id.is(normalized.object_id)
    }) {
        return refuse(
            KeyingVerificationCode::ObjectMismatch,
            "access manifest object does not match expected object",
        );
    }
    if let Some(path) = checkpoint {
        check_access_manifest_local_checkpoint(&manifest.link(&manifest_hash_hex), path)?;
    }
    Ok(())
}
