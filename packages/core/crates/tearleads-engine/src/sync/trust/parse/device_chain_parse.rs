//! Explicit wire-JSON parsing boundary for user device-chain pages
//! (`GET /auth/device-states/{userId}`), own-device key-epoch payloads
//! (`GET /auth/device-state/keys`), and projection signer-warmup batches.

use serde_json::Value;
use tearleads_core::canonical::StringSet;
use tearleads_proto::v1::ArtifactJson;

use crate::sync::runner::executor::projection_org_id;
use crate::sync::runner::executor_peer_collect::collect_missing_projection_device_chain_users;
use crate::sync::trust::device_chain::USER_DEVICE_CHAIN_PAGE_LIMIT;
use crate::sync::{SyncError, WriterKeyMap, artifact_from_json};

/// Borrowed wire JSON view over one `GET /auth/device-states/{userId}` page.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct DeviceChainPageWire<'a>(&'a Value);

impl<'a> DeviceChainPageWire<'a> {
    /// Wraps a decoded `GET /auth/device-states/{userId}` JSON page.
    #[must_use]
    pub(crate) const fn from_wire(page: &'a Value) -> Self {
        Self(page)
    }
}

/// Borrowed slice of raw device-chain link wire objects collected from server pages.
#[derive(Clone, Copy)]
#[repr(transparent)]
pub(crate) struct DeviceChainLinksWire<'a>(&'a [Value]);

impl<'a> DeviceChainLinksWire<'a> {
    /// Wraps a slice of wire JSON device-chain link objects.
    #[must_use]
    pub(crate) const fn from_wire(links: &'a [Value]) -> Self {
        Self(links)
    }

    /// Canonicalizes each link in order until `visit` returns `false`.
    #[inline]
    pub(crate) fn for_each_artifact(
        self,
        mut visit: impl FnMut(Result<ArtifactJson, SyncError>) -> bool,
    ) {
        for link in self.0 {
            if !visit(artifact_from_json(link)) {
                break;
            }
        }
    }
}

/// Parses one `GET /auth/device-states/{userId}` wire page, validating strict
/// ascending link versions and appending links into `all_links`.
pub(crate) fn parse_device_chain_page(
    page: DeviceChainPageWire<'_>,
    after_version: u64,
    all_links: &mut Vec<Value>,
) -> Result<(u64, Option<u64>, Option<String>, bool), SyncError> {
    let resp = page.0;
    let head = resp.get("head").and_then(Value::as_object);
    let server_head_version = head.and_then(|h| h.get("version")).and_then(Value::as_u64);
    let server_head_hash = head
        .and_then(|h| h.get("stateHash"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let links = resp
        .get("links")
        .and_then(Value::as_array)
        .ok_or_else(|| SyncError::protocol("device-states response missing links array"))?;
    if links.is_empty() {
        return Ok((after_version, server_head_version, server_head_hash, true));
    }
    let mut last_ver_in_page = after_version;
    for link in links {
        let link_ver = link
            .get("state")
            .and_then(|s| s.get("version"))
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                SyncError::protocol("device-states link missing integer state.version")
            })?;
        if link_ver <= last_ver_in_page {
            return Err(SyncError::protocol(
                "device-states page links did not advance strictly in version order",
            ));
        }
        last_ver_in_page = link_ver;
        all_links.push(link.clone());
    }
    let done_by_head = server_head_version.is_some_and(|hv| last_ver_in_page >= hv);
    let reached_end = done_by_head || links.len() < USER_DEVICE_CHAIN_PAGE_LIMIT;
    Ok((
        last_ver_in_page,
        server_head_version,
        server_head_hash,
        reached_end,
    ))
}

/// Borrowed wire JSON view over a `GET /auth/device-state/keys` response.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct DeviceKeysResponseWire<'a>(&'a Value);

impl<'a> DeviceKeysResponseWire<'a> {
    /// Wraps a decoded `GET /auth/device-state/keys` JSON payload.
    #[must_use]
    pub const fn from_wire(resp: &'a Value) -> Self {
        Self(resp)
    }

    /// Extracts the required `head.stateHash` string from the response.
    #[inline]
    pub(crate) fn head_state_hash(self) -> Result<&'a str, SyncError> {
        let head = self
            .0
            .get("head")
            .and_then(Value::as_object)
            .ok_or_else(|| SyncError::protocol("device-state/keys response missing head"))?;
        head.get("stateHash")
            .and_then(Value::as_str)
            .ok_or_else(|| SyncError::protocol("device-state/keys head missing stateHash"))
    }

    /// Extracts and canonicalizes the required `keyEnvelopes` field.
    #[inline]
    pub(crate) fn key_envelopes_artifact(self) -> Result<ArtifactJson, SyncError> {
        let raw_envs = self.0.get("keyEnvelopes").ok_or_else(|| {
            SyncError::protocol("device-state/keys response missing keyEnvelopes")
        })?;
        artifact_from_json(raw_envs)
    }

    /// Extracts and canonicalizes the optional `sealedUserKeyring` field (`null` when absent).
    #[inline]
    pub(crate) fn sealed_user_keyring_artifact(self) -> Result<ArtifactJson, SyncError> {
        let kr_val = self.0.get("sealedUserKeyring").unwrap_or(&Value::Null);
        artifact_from_json(kr_val)
    }
}

/// Borrowed slice of pre-verification projection wire objects inspected to find
/// missing enrolled device signers before verifying signatures.
#[derive(Debug, Clone, Copy)]
#[repr(transparent)]
pub struct ProjectionWireSlice<'a>(&'a [&'a Value]);

impl<'a> ProjectionWireSlice<'a> {
    /// Wraps a slice of wire projection JSON references.
    #[must_use]
    pub const fn from_refs(projections: &'a [&'a Value]) -> Self {
        Self(projections)
    }

    /// Returns the first organization ID found across the projections, if any.
    #[inline]
    #[must_use]
    pub(crate) fn first_org_id(self) -> Option<&'a str> {
        self.0
            .iter()
            .find_map(|p| projection_org_id(crate::sync::ServedProjectionRef::from_wire(p)))
    }

    /// Collects user IDs whose cited enrolled device signers are not yet present
    /// in `signers`.
    #[inline]
    #[must_use]
    pub(crate) fn collect_missing_device_chain_users(self, signers: &WriterKeyMap) -> StringSet {
        let mut missing = StringSet::new();
        for proj in self.0 {
            missing.extend(collect_missing_projection_device_chain_users(
                crate::sync::ServedProjectionRef::from_wire(proj),
                signers,
            ));
        }
        missing
    }
}
