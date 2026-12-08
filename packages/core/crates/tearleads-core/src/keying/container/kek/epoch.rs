//! A container's key epoch and the public commitment that names it:
//! `normalizeContainerKeyEpoch`, `computeContainerKeyEpochHash`,
//! `isContainerKekMaterialId`, and `computeContainerKekPublicCommitment` of
//! `@tearleads/crypto`.

use crate::canonical::KeyingHashDomain;
use crate::keying::container::grants::{
    container_kek_wrapping_public_key, normalize_container_kek_wrapping_public_key,
};
use crate::keying::reader::{
    assert_exact_keys, is_sha256_hex, read_hash_string, read_nullable_string,
    read_positive_integer, read_string,
};
use crate::keying::{Draft, JsString, JsValue, KeyingResult, domain_hash, refuse_error};

const EPOCH: &str = "container key epoch";

/// `CONTAINER_KEK_MATERIAL_ID_PREFIX`: what a key epoch id that commits to
/// its key begins with. The SHA-256 of the commitment follows, in hex.
pub const CONTAINER_KEK_MATERIAL_ID_PREFIX: &str = "tearleads.container-kek.v2.sha256:";

pub(super) const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `isContainerKekMaterialId`: whether `value` is a key epoch id that
/// commits to its key.
#[must_use]
pub fn is_container_kek_material_id(value: &str) -> bool {
    value
        .strip_prefix(CONTAINER_KEK_MATERIAL_ID_PREFIX)
        .is_some_and(is_sha256_hex)
}

/// One key epoch of a container, as the container's server holds it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContainerKeyEpoch<'t> {
    /// The epoch's id, which commits to its key.
    pub id: JsString<'t>,
    /// The container.
    pub container_id: JsString<'t>,
    /// Which of the container's key epochs this is, counted from one.
    pub key_epoch: f64,
    /// The manifest the epoch is served with.
    pub access_manifest_hash: &'t str,
    /// The parent's key epoch this one is wrapped to, or `None` for a root.
    pub parent_container_key_epoch_id: Option<JsString<'t>>,
    /// The event that began the epoch.
    pub created_by_event_hash: &'t str,
    /// The manifest that event left.
    pub created_by_manifest_hash: &'t str,
}

impl<'t> ContainerKeyEpoch<'t> {
    /// `normalizeContainerKeyEpoch`: the key epoch `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a key epoch requires,
    /// in the order the TypeScript reads them.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "accessManifestHash",
                "containerId",
                "createdByEventHash",
                "createdByManifestHash",
                "id",
                "keyEpoch",
                "parentContainerKeyEpochId",
            ],
            EPOCH,
        )?;
        Ok(Self {
            id: read_string(record, "id", EPOCH)?,
            container_id: read_string(record, "containerId", EPOCH)?,
            key_epoch: read_positive_integer(record, "keyEpoch", EPOCH)?,
            access_manifest_hash: read_hash_string(record, "accessManifestHash", EPOCH)?,
            parent_container_key_epoch_id: read_nullable_string(
                record,
                "parentContainerKeyEpochId",
                EPOCH,
            )?,
            created_by_event_hash: read_hash_string(record, "createdByEventHash", EPOCH)?,
            created_by_manifest_hash: read_hash_string(record, "createdByManifestHash", EPOCH)?,
        })
    }

    /// The key epoch as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("id", self.id.into()),
            ("containerId", self.container_id.into()),
            ("keyEpoch", self.key_epoch.into()),
            ("accessManifestHash", self.access_manifest_hash.into()),
            (
                "parentContainerKeyEpochId",
                self.parent_container_key_epoch_id.into(),
            ),
            ("createdByEventHash", self.created_by_event_hash.into()),
            (
                "createdByManifestHash",
                self.created_by_manifest_hash.into(),
            ),
        ])
    }

    /// `computeContainerKeyEpochHash`: the hash a wrap to a child of the
    /// container names this epoch by.
    ///
    /// # Errors
    ///
    /// The serializer's refusal of an id that is not well-formed Unicode.
    pub fn hash(&self) -> KeyingResult<[u8; 32]> {
        key_epoch_hash(self.draft())
    }
}

/// `computeContainerKeyEpochHash`: the hash of the key epoch `key_epoch`
/// holds.
///
/// # Errors
///
/// As [`ContainerKeyEpoch::normalize`], then as [`ContainerKeyEpoch::hash`].
pub fn container_key_epoch_hash(key_epoch: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    ContainerKeyEpoch::normalize(key_epoch)?.hash()
}

/// The hash of a key epoch that is written as `epoch`.
pub(super) fn key_epoch_hash(epoch: Draft<'_>) -> KeyingResult<[u8; 32]> {
    domain_hash(KeyingHashDomain::ContainerKeyEpoch, epoch)
}

/// A public key a commitment is taken of: a value of an artifact, whatever
/// it is, or text that crossed beside one.
#[derive(Debug, Clone, Copy)]
pub enum PublicKeySource<'t, 'k> {
    /// A value of an artifact or of evidence.
    Value(JsValue<'t>),
    /// Text, which is a string and well-formed because it is a `str`.
    Text(&'k str),
}

impl<'t> PublicKeySource<'t, 't> {
    fn normalize(self) -> KeyingResult<Option<&'t str>> {
        match self {
            Self::Value(value) => normalize_container_kek_wrapping_public_key(value),
            Self::Text(text) => container_kek_wrapping_public_key(text).map(Some),
        }
    }
}

/// The hash a key epoch id commits to its key with: of a container's
/// `key_epoch`th key, for a container id the caller holds to be truthy.
pub(super) fn commitment_digest<'t>(
    container_id: Draft<'t>,
    key_epoch: Option<f64>,
    public_key: PublicKeySource<'t, 't>,
) -> KeyingResult<[u8; 32]> {
    let Some(key_epoch) =
        key_epoch.filter(|epoch| epoch.fract() == 0.0 && (1.0..=MAX_SAFE_INTEGER).contains(epoch))
    else {
        return refuse_error("Container KEK commitment requires an ID and positive epoch");
    };
    let Some(public_key) = public_key.normalize()? else {
        return refuse_error("Container KEK commitment requires a public key");
    };
    domain_hash(
        KeyingHashDomain::ContainerKekPublicCommitment,
        Draft::object([
            ("version", 2_u32.into()),
            ("containerId", container_id),
            ("keyEpoch", key_epoch.into()),
            ("publicKey", public_key.into()),
        ]),
    )
}

/// `computeContainerKekPublicCommitment`, without the prefix that makes its
/// answer a key epoch id: the hash that commits to `containerKeyPublicKey`
/// as the `keyEpoch`th key of `containerId`, the three properties of
/// `commitment`. Whoever holds the key derives the same hash, so the id says
/// which key an epoch has.
///
/// # Errors
///
/// A plain error for a container id that is falsy, a key epoch that is not a
/// safe integer above zero, or no key; `invalid_shape` for a key that is not
/// an ML-KEM-1024 public key in canonical base64; then the serializer's
/// refusal of an id that is not well-formed Unicode.
pub fn container_kek_public_commitment(commitment: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let Some(commitment) = commitment.as_record() else {
        return refuse_error("Container KEK commitment requires an ID and positive epoch");
    };
    let container_id = commitment.get("containerId");
    let key_epoch = commitment
        .get("keyEpoch")
        .as_number()
        .filter(|_| container_id.is_truthy());
    commitment_digest(
        container_id.into(),
        key_epoch,
        PublicKeySource::Value(commitment.get("containerKeyPublicKey")),
    )
}
