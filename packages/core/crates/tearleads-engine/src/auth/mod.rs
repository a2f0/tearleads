//! Target-neutral authentication lifecycle workflows in `tearleads-engine`:
//! user registration (`POST /auth/register`), device enrollment & management
//! (`PUT /auth/device-state`, `GET /auth/device-states/{userId}`), multi-device
//! pairing (`POST /auth/device-pairing/*`), TOTP two-factor authentication
//! (`GET /auth/two-factor`, `POST /auth/two-factor/*`), and active session
//! listing/revocation (`GET /auth/sessions`, `DELETE /auth/sessions/{sessionId}`).

pub(crate) mod current_enrollment;
mod device_chain_pins;
pub use device_chain_pins::pinned_root_keys;
mod device_chain_read;
mod device_chain_read_step;
#[cfg(test)]
pub(crate) use device_chain_read::fetch_optional_verified_device_chain_unpersisted;
pub use device_chain_read_step::DeviceChainReadStep;
/// User device enrollment and verified chain persistence (`PUT /auth/device-state`).
pub mod device_enrollment;
mod device_enrollment_helpers;
mod device_field_update;
/// Device key generation, sealed labels/descriptors, and device-state authoring.
pub mod device_keys;
mod device_list_read;
pub use device_list_read::{DeviceListRead, DeviceListReadStep};
/// Device listing, label and descriptor updates, and removal (with key-epoch rotation).
pub mod device_management;
mod device_management_ops;
/// Multi-device pairing initiator and approver workflows.
pub mod device_pairing;
mod device_pairing_approver;
mod device_pairing_replace;
mod device_pairing_types;
/// Seed-phrase identity recovery and fresh device enrollment workflow.
pub mod device_recovery;
mod device_recovery_enroll;
mod device_state_author;
mod device_state_envelopes;
/// The enrolled device of an install as the signer of its user's changes.
pub mod enrolled_signer;
mod joined_device;
/// User registration and personal organization bootstrap (`POST /auth/register`).
pub mod register;
mod register_bundle;
mod register_containers;
mod register_documents;
pub(crate) mod register_org_create;
mod register_persist;
/// Founding principal policy builders and persistence (`Admins`, `Members`, `Organization`).
pub mod register_policies;
mod register_priming;
pub use register_priming::PrimedBootstrapProjections;
mod register_types;
/// Active session listing and revocation (`GET /auth/sessions`, `DELETE /auth/sessions/{id}`).
pub mod sessions;
/// Two-factor authentication status, setup, enable, disable, and recovery codes.
pub mod two_factor;
pub mod unanswered_rotation;

use std::borrow::Cow;

use serde_json::Value;
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse};
use tearleads_core::canonical::{CanonicalJson, CanonicalNumber, CanonicalObject};
use tearleads_core::hash::{hkdf_sha256, sha256_bytes};
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::sync::error::find_header;
use crate::sync::http::canonical_auth_origin;
use crate::sync::{MAX_SAFE_JS_INTEGER, SyncError, hex_lower, hex_nibble};

/// Namespace UUID used by `deriveRegistrationOrganizationId` (`bootstrapRootContainer.ts`).
pub(crate) const PERSONAL_ORG_NAMESPACE: [u8; 16] = [
    0x62, 0xb5, 0x73, 0xbf, 0x47, 0x2a, 0x4f, 0x93, 0x87, 0xcf, 0x07, 0x8e, 0x25, 0xa1, 0xd2, 0x68,
];

/// Namespace UUID used by `deriveStableDocumentId` (`stableDocumentId.ts`).
pub(crate) const STABLE_DOCUMENT_ID_NAMESPACE: [u8; 16] = [
    0x7a, 0x1c, 0x94, 0xe0, 0x5b, 0x63, 0x4e, 0x11, 0x9f, 0x2d, 0xa8, 0x74, 0x36, 0xc1, 0x0e, 0x52,
];

/// Namespace UUID used by `deriveSystemContainerId` (`createChild.ts`).
pub(crate) const SYSTEM_CONTAINER_ID_NAMESPACE: [u8; 16] = [
    0xc5, 0x5e, 0x8f, 0x2e, 0x3d, 0x82, 0x4b, 0x4d, 0x8d, 0xbd, 0x0d, 0xd2, 0xd3, 0x60, 0xb3, 0x6d,
];

/// Formats selected non-sensitive fields of a struct with `debug_struct(...).finish_non_exhaustive()`,
/// preserving `{:#?}` pretty-printing while redacting secret fields.
pub(super) fn debug_non_exhaustive(
    f: &mut std::fmt::Formatter<'_>,
    name: &str,
    fields: &[(&str, &dyn std::fmt::Debug)],
) -> std::fmt::Result {
    let mut d = f.debug_struct(name);
    for (k, v) in fields {
        d.field(k, v);
    }
    d.finish_non_exhaustive()
}

macro_rules! impl_redacted_debug {
    ($ty:ty, $name:literal, |$s:ident| [ $( ($field:literal, $expr:expr) ),+ $(,)? ]) => {
        impl std::fmt::Debug for $ty {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                let $s = self;
                $crate::auth::debug_non_exhaustive(f, $name, &[$(($field, $expr)),+])
            }
        }
    };
}
pub(super) use impl_redacted_debug;

/// Builds a canonical JSON object from `(key, value)` pairs.
#[inline(never)]
pub(crate) fn canonical_obj<'a>(
    entries: Vec<(&'a str, CanonicalJson<'a>)>,
) -> Result<CanonicalObject<'a>, SyncError> {
    let pairs = entries
        .into_iter()
        .map(|(k, v)| (Cow::Borrowed(k), v))
        .collect();
    CanonicalObject::from_entries(pairs)
        .map_err(|err| SyncError::Crypto(format!("invalid canonical object: {err}")))
}

/// Encodes a domain-separated canonical JSON envelope `{ domain, payload }` as UTF-8 bytes.
#[inline(never)]
pub(crate) fn canonical_domain_bytes(
    domain: &str,
    payload: CanonicalObject<'_>,
) -> Result<Vec<u8>, SyncError> {
    let root = canonical_obj(vec![
        ("domain", CanonicalJson::from(domain)),
        ("payload", CanonicalJson::Object(payload)),
    ])?;
    Ok(CanonicalJson::Object(root)
        .to_canonical_string()
        .into_bytes())
}

/// Encodes a JS-safe non-negative integer as [`CanonicalJson`].
#[inline(never)]
pub(crate) fn canonical_u64(val: u64) -> Result<CanonicalJson<'static>, SyncError> {
    if val > MAX_SAFE_JS_INTEGER {
        return Err(SyncError::Crypto(format!(
            "canonical integer {val} exceeds JS MAX_SAFE_INTEGER ({MAX_SAFE_JS_INTEGER})"
        )));
    }
    #[allow(clippy::cast_precision_loss)]
    let f = val as f64;
    CanonicalNumber::new(f)
        .map(CanonicalJson::Number)
        .map_err(|err| SyncError::Crypto(format!("invalid canonical integer: {err}")))
}

/// Derives a 32-byte HKDF-SHA-256 key wrapped in [`Zeroizing`].
#[inline(never)]
pub(crate) fn hkdf_32(
    ikm: &[u8],
    salt: &[u8],
    info: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SyncError> {
    let raw = hkdf_sha256(ikm, salt, info, 32)?;
    let arr: [u8; 32] = raw
        .as_slice()
        .try_into()
        .map_err(|_| SyncError::crypto("HKDF-SHA256 did not return 32 bytes"))?;
    Ok(Zeroizing::new(arr))
}

/// Returns `true` iff `value` is a lowercase hexadecimal string of exact `len` characters.
pub(crate) fn is_lower_hex_of_len(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Decodes a lowercase hexadecimal string of even length into bytes.
pub(crate) fn decode_lower_hex(hex: &str) -> Result<Vec<u8>, SyncError> {
    if !hex.len().is_multiple_of(2) {
        return Err(SyncError::crypto(
            "expected even-length lowercase hex string",
        ));
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for &[hi_b, lo_b] in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(hi_b)?;
        let lo = hex_nibble(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

/// Derives a deterministic UUIDv4-shaped identifier matching `deriveStableUuidV4Shaped`
/// (`SHA-1(namespaceBytes || utf8(name))`, version nibble `4`, RFC 4122 variant `8..b`).
#[must_use]
pub fn derive_stable_uuid_v4_shaped(namespace: &[u8; 16], name: &str) -> String {
    let mut input = Vec::with_capacity(16 + name.len());
    input.extend_from_slice(namespace);
    input.extend_from_slice(name.as_bytes());
    let digest = sha1_bytes(&input);
    let mut bytes = [0_u8; 16];
    for (dst, src) in bytes.iter_mut().zip(digest.iter()) {
        *dst = *src;
    }
    if let Some(b) = bytes.get_mut(6) {
        *b = (*b & 0x0f) | 0x40;
    }
    if let Some(b) = bytes.get_mut(8) {
        *b = (*b & 0x3f) | 0x80;
    }
    let hex = hex_lower(&bytes);
    format!(
        "{}-{}-{}-{}-{}",
        hex.get(0..8).unwrap_or_default(),
        hex.get(8..12).unwrap_or_default(),
        hex.get(12..16).unwrap_or_default(),
        hex.get(16..20).unwrap_or_default(),
        hex.get(20..32).unwrap_or_default(),
    )
}

/// Derives the deterministic personal organization UUID for `root_container_id`
/// matching `deriveRegistrationOrganizationId`. The ids of all other organizations
/// are random, so this also tells which of a user's roots is the personal one.
#[must_use]
pub fn derive_registration_organization_id(root_container_id: &str) -> String {
    derive_stable_uuid_v4_shaped(&PERSONAL_ORG_NAMESPACE, root_container_id)
}

/// Derives a deterministic document UUID from its local identifier matching `deriveStableDocumentId`.
#[must_use]
pub fn derive_stable_document_id(local_id: &str) -> String {
    derive_stable_uuid_v4_shaped(&STABLE_DOCUMENT_ID_NAMESPACE, local_id)
}

/// Derives a deterministic system container UUID matching `deriveSystemContainerId`.
#[must_use]
pub fn derive_system_container_id(parent_container_id: &str, system_slot: &str) -> String {
    derive_stable_uuid_v4_shaped(
        &SYSTEM_CONTAINER_ID_NAMESPACE,
        &format!("{parent_container_id}\0{system_slot}"),
    )
}

/// Derives an organization-scoped container system slot (`sys_v1_<base64url>`)
/// matching `deriveOrganizationSystemSlot` (`organizationSystemSlot.ts`) and
/// `formatContainerSystemSlot` (`containerSystemSlot.ts`).
///
/// # Errors
/// Returns [`SyncError::Protocol`] if `namespace` or `organization_id` is empty.
pub fn derive_organization_system_slot(
    namespace: &str,
    organization_id: &str,
) -> Result<String, SyncError> {
    if namespace.is_empty() || organization_id.is_empty() {
        return Err(SyncError::protocol(
            "organization system slot requires non-empty namespace and organizationId",
        ));
    }
    let label = CanonicalJson::Object(canonical_obj(vec![
        ("namespace", CanonicalJson::from(namespace)),
        ("organizationId", CanonicalJson::from(organization_id)),
        ("version", canonical_u64(1)?),
    ])?)
    .to_canonical_string();
    let digest = sha256_bytes(label.as_bytes());
    let encoded = encode_canonical_base64(&digest)
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_owned();
    Ok(format!("sys_v1_{encoded}"))
}

/// RFC 3174 SHA-1 used exclusively for deterministic UUIDv5/UUIDv4-shaped ID
/// derivation parity with `deriveStableUuidV4Shaped` (never for cryptographic
/// security).
#[allow(clippy::indexing_slicing)]
fn sha1_bytes(data: &[u8]) -> [u8; 20] {
    let mut state: [u32; 5] = [
        0x6745_2301,
        0xefcd_ab89,
        0x98ba_dcfe,
        0x1032_5476,
        0xc3d2_e1f0,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(data.len() + 72);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    let mut schedule = [0_u32; 80];
    for block in padded.as_chunks::<64>().0 {
        for (idx, word) in schedule.iter_mut().take(16).enumerate() {
            let off = idx * 4;
            *word =
                u32::from_be_bytes([block[off], block[off + 1], block[off + 2], block[off + 3]]);
        }
        for idx in 16..80 {
            schedule[idx] =
                (schedule[idx - 3] ^ schedule[idx - 8] ^ schedule[idx - 14] ^ schedule[idx - 16])
                    .rotate_left(1);
        }
        let [mut va, mut vb, mut vc, mut vd, mut ve] = state;
        for (round, &word) in schedule.iter().enumerate() {
            let (round_fn, round_k) = match round {
                0..=19 => ((vb & vc) | ((!vb) & vd), 0x5a82_7999_u32),
                20..=39 => (vb ^ vc ^ vd, 0x6ed9_eba1_u32),
                40..=59 => ((vb & vc) | (vb & vd) | (vc & vd), 0x8f1b_bcdc_u32),
                _ => (vb ^ vc ^ vd, 0xca62_c1d6_u32),
            };
            let temp = va
                .rotate_left(5)
                .wrapping_add(round_fn)
                .wrapping_add(ve)
                .wrapping_add(round_k)
                .wrapping_add(word);
            ve = vd;
            vd = vc;
            vc = vb.rotate_left(30);
            vb = va;
            va = temp;
        }
        state[0] = state[0].wrapping_add(va);
        state[1] = state[1].wrapping_add(vb);
        state[2] = state[2].wrapping_add(vc);
        state[3] = state[3].wrapping_add(vd);
        state[4] = state[4].wrapping_add(ve);
    }

    let mut out = [0_u8; 20];
    for (idx, word) in state.iter().enumerate() {
        out[idx * 4..idx * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

/// Sends an unauthenticated JSON HTTP request with optional extra headers
/// (e.g. `X-Pairing-Status-Token`) directly over [`HttpPort`], enforcing
/// canonical API origin binding and structured error classification.
pub(crate) fn send_unauthenticated_json<H: HttpPort + ?Sized>(
    api_origin: &str,
    http: &mut H,
    method: HttpMethod,
    path_and_query: &str,
    extra_headers: &[HttpHeader],
    body: Option<&Value>,
) -> Result<Value, SyncError> {
    let origin = canonical_auth_origin(api_origin)?;
    let url = if path_and_query.starts_with('/') {
        format!("{origin}{path_and_query}")
    } else {
        format!("{origin}/{path_and_query}")
    };
    let encoded_body = match body {
        Some(val) => serde_json::to_vec(val)
            .map_err(|err| SyncError::Protocol(format!("failed to encode request JSON: {err}")))?,
        None => Vec::new(),
    };
    let mut headers = Vec::with_capacity(extra_headers.len() + 2);
    headers.push(HttpHeader {
        name: "Accept".to_owned(),
        value: "application/json".to_owned(),
    });
    if body.is_some() {
        headers.push(HttpHeader {
            name: "Content-Type".to_owned(),
            value: "application/json".to_owned(),
        });
    }
    headers.extend_from_slice(extra_headers);
    let resp = http.send(&HttpRequest {
        method,
        url,
        headers,
        body: encoded_body,
    })?;
    if (200..300).contains(&resp.status) {
        if resp.body.is_empty() {
            return Ok(Value::Null);
        }
        return crate::json_build::parse_json_slice(&resp.body)
            .map_err(|err| SyncError::Protocol(format!("invalid JSON response body: {err}")));
    }
    Err(classify_http_response(&resp))
}

fn classify_http_response(resp: &HttpResponse) -> SyncError {
    let parsed_body = crate::json_build::parse_json_slice(&resp.body).ok();
    let code = parsed_body
        .as_ref()
        .and_then(|v| v.get("code"))
        .and_then(Value::as_str)
        .map(str::to_owned);
    let message = parsed_body
        .as_ref()
        .and_then(|v| v.get("error").or_else(|| v.get("message")))
        .and_then(Value::as_str)
        .map_or_else(|| format!("HTTP {}", resp.status), str::to_owned);
    let retry_after_ms = find_header(&resp.headers, "retry-after")
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .map(|secs| secs.saturating_mul(1_000));
    SyncError::http_status(resp.status, code, message, retry_after_ms, parsed_body)
}

#[inline(never)]
pub(crate) fn req_str<'a>(val: &'a Value, field: &str, label: &str) -> Result<&'a str, SyncError> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| SyncError::Protocol(format!("{label} missing string field {field}")))
}

#[inline(never)]
pub(crate) fn opt_str(val: &Value, field: &str) -> Option<String> {
    val.get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// Copies a slice of `Zeroizing<[u8; 32]>` user key-epoch secrets into a
/// contiguous `Zeroizing<Vec<[u8; 32]>>` so temporary raw-key slices are wiped
/// on drop.
pub(crate) fn copy_zeroized_secrets(secrets: &[Zeroizing<[u8; 32]>]) -> Zeroizing<Vec<[u8; 32]>> {
    Zeroizing::new(secrets.iter().map(|s| **s).collect())
}

/// Returns `true` when `fetch_and_open_user_device_keys` (`sync/trust/device_keys.rs`)
/// reported that the server's `/auth/device-state/keys` head moved concurrently
/// past the chain head we just fetched.
///
/// Centralized here rather than adding a new `SyncError` variant because `sync/`
/// is intentionally left untouched in this PR to preserve cross-PR non-overlap.
pub(crate) fn is_stale_device_chain_head_key_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Protocol(msg) if msg.contains("does not match verified device chain head")
    )
}

#[cfg(test)]
pub(crate) mod tests;
