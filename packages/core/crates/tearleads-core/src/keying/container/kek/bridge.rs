//! Container KEK predecessor bridges: a key epoch's key wrapped under the
//! next epoch's. `containerKekPredecessor.ts` of `@tearleads/crypto`.
//!
//! These are the normalizer and the hash. A bridge is read and never
//! unwrapped here.

use super::epoch::is_container_kek_material_id;
use super::keyring::{AES_GCM_IV_BYTES, canonical_base64_text, invalid_shape};
use crate::canonical::KeyingHashDomain;
use crate::keying::reader::{assert_exact_keys, read_positive_integer, read_string};
use crate::keying::{
    Draft, JsString, JsValue, KeyingResult, KeyingVerificationCode, domain_hash, refuse,
    refuse_error,
};

const BRIDGE: &str = "container KEK predecessor bridge";

/// `CONTAINER_KEK_PREDECESSOR_WRAP_SUITE`: the one suite a bridge wraps
/// under.
pub const CONTAINER_KEK_PREDECESSOR_WRAP_SUITE: &str =
    "tearleads.container-kek-wrap.aes-256-gcm-predecessor-kek";

/// The length of a wrapped container key: the key and its AES-GCM tag.
pub const WRAPPED_CONTAINER_KEK_BYTES: u32 = 48;

/// A container KEK predecessor bridge as its normalizer returns it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ContainerKekPredecessorBridge<'t> {
    /// The container whose keys the bridge connects.
    pub container_id: JsString<'t>,
    /// The id of the key epoch whose key is wrapped.
    pub predecessor_container_key_epoch_id: &'t str,
    /// The id of the key epoch whose key wraps.
    pub successor_container_key_epoch_id: &'t str,
    /// The nonce, in canonical base64.
    pub iv: &'t str,
    /// The wrapped key, in canonical base64.
    pub wrapped_key: &'t str,
}

/// The id `text` is, if it commits to key material.
fn material_id(text: JsString<'_>) -> Option<&str> {
    text.well_formed()
        .filter(|id| is_container_kek_material_id(id))
}

impl<'t> ContainerKekPredecessorBridge<'t> {
    /// `normalizeContainerKekPredecessorBridge`: the bridge `value` holds.
    ///
    /// # Errors
    ///
    /// The refusal of the first field that is not what a bridge requires,
    /// in the order the TypeScript checks them: `invalid_shape`, but
    /// `key_epoch_reuse` for a bridge from an epoch to itself, and a plain
    /// error, as the TypeScript's is, for a nonce of another length.
    pub fn normalize(value: JsValue<'t>) -> KeyingResult<Self> {
        let record = assert_exact_keys(
            value,
            &[
                "containerId",
                "iv",
                "predecessorContainerKeyEpochId",
                "successorContainerKeyEpochId",
                "version",
                "wrappedKey",
                "wrappingSuite",
            ],
            BRIDGE,
        )?;
        if read_positive_integer(record, "version", BRIDGE)?.partial_cmp(&1.0)
            != Some(core::cmp::Ordering::Equal)
        {
            return invalid_shape(BRIDGE, " version is unsupported");
        }
        if read_string(record, "wrappingSuite", BRIDGE)? != CONTAINER_KEK_PREDECESSOR_WRAP_SUITE {
            return invalid_shape(BRIDGE, " wrapping suite is unsupported");
        }
        let container_id = read_string(record, "containerId", BRIDGE)?;
        let predecessor = read_string(record, "predecessorContainerKeyEpochId", BRIDGE)?;
        let successor = read_string(record, "successorContainerKeyEpochId", BRIDGE)?;
        let iv = read_string(record, "iv", BRIDGE)?;
        let wrapped_key = read_string(record, "wrappedKey", BRIDGE)?;
        let (Some(predecessor), Some(successor)) =
            (material_id(predecessor), material_id(successor))
        else {
            return invalid_shape(BRIDGE, " epoch ids must commit to key material");
        };
        if predecessor == successor {
            return refuse(
                KeyingVerificationCode::KeyEpochReuse,
                [BRIDGE, " must connect distinct epochs"].concat(),
            );
        }
        if canonical_base64_text(iv, "container KEK predecessor bridge.iv")? != AES_GCM_IV_BYTES {
            return refuse_error("Container KEK predecessor bridge IV must be 12 bytes");
        }
        let wrapped_key_bytes =
            canonical_base64_text(wrapped_key, "container KEK predecessor bridge.wrappedKey")?;
        if wrapped_key_bytes != WRAPPED_CONTAINER_KEK_BYTES {
            return invalid_shape(BRIDGE, " ciphertext must be 48 bytes");
        }
        Ok(Self {
            container_id,
            predecessor_container_key_epoch_id: predecessor,
            successor_container_key_epoch_id: successor,
            iv: iv.as_str(),
            wrapped_key: wrapped_key.as_str(),
        })
    }

    /// The bridge as the TypeScript hands it to the serializer.
    #[must_use]
    pub fn draft(&self) -> Draft<'t> {
        Draft::object([
            ("version", 1_u32.into()),
            ("wrappingSuite", CONTAINER_KEK_PREDECESSOR_WRAP_SUITE.into()),
            ("containerId", self.container_id.into()),
            (
                "predecessorContainerKeyEpochId",
                self.predecessor_container_key_epoch_id.into(),
            ),
            (
                "successorContainerKeyEpochId",
                self.successor_container_key_epoch_id.into(),
            ),
            ("iv", self.iv.into()),
            ("wrappedKey", self.wrapped_key.into()),
        ])
    }

    /// Refuses a bridge the serializer refuses: one of a container whose id
    /// is not well-formed Unicode.
    ///
    /// # Errors
    ///
    /// The serializer's refusal.
    pub fn guard(&self) -> KeyingResult<()> {
        self.draft().guard("payload").map(|_| ())
    }
}

/// `computeContainerKekPredecessorBridgeHash`: the hash of the bridge
/// `bridge` holds, framed under
/// `tearleads.keying.container-kek-predecessor-bridge`.
///
/// # Errors
///
/// As [`ContainerKekPredecessorBridge::normalize`], then the serializer's
/// refusal of an id that is not well-formed Unicode.
pub fn container_kek_predecessor_bridge_hash(bridge: JsValue<'_>) -> KeyingResult<[u8; 32]> {
    let bridge = ContainerKekPredecessorBridge::normalize(bridge)?;
    domain_hash(
        KeyingHashDomain::ContainerKekPredecessorBridge,
        bridge.draft(),
    )
}
