//! Deterministic HKDF-SHA256 `UUIDv4` purge replacement identifier derivation.
//!
//! Replaces WebCrypto `crypto.subtle` round-trips in
//! `packages/client-sdk/src/workflows/sync/purgeReplacementIds.ts` using
//! `tearleads_core::hash` with `Zeroizing` key material.

use tearleads_core::hash::{hkdf_sha256_expand, hkdf_sha256_extract};

use crate::ClientError;

const CONTAINER_ID_DOMAIN: &str = "tearleads:purge-replacement:container:v1";
const DOCUMENT_ID_DOMAIN: &str = "tearleads:purge-replacement:document:v1";
const HKDF_SALT_PREFIX: &str = "tearleads.purge-replacement-ids.hkdf-salt.v1";

/// Domain separating container vs document replacement UUID derivation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PurgeReplacementDomain {
    /// Purged container replacement ID domain.
    Container,
    /// Purged document replacement ID domain.
    Document,
}

impl PurgeReplacementDomain {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Container => CONTAINER_ID_DOMAIN,
            Self::Document => DOCUMENT_ID_DOMAIN,
        }
    }
}

fn encode_length_prefixed(chunks: &[&[u8]]) -> Result<Vec<u8>, ClientError> {
    let mut total: usize = 0;
    for chunk in chunks {
        let len_plus_header = chunk.len().checked_add(4).ok_or_else(|| {
            ClientError::InvalidArgument("length-prefixed chunk size overflow".to_owned())
        })?;
        total = total.checked_add(len_plus_header).ok_or_else(|| {
            ClientError::InvalidArgument("length-prefixed buffer size overflow".to_owned())
        })?;
    }
    let mut output = Vec::with_capacity(total);
    for chunk in chunks {
        let len = u32::try_from(chunk.len()).map_err(|_| {
            ClientError::InvalidArgument("length-prefixed chunk exceeds u32::MAX".to_owned())
        })?;
        output.extend_from_slice(&len.to_be_bytes());
        output.extend_from_slice(chunk);
    }
    Ok(output)
}

fn format_uuid_v4(raw: &[u8]) -> Result<String, ClientError> {
    let mut bytes = [0_u8; 16];
    let slice = raw.get(0..16).ok_or_else(|| {
        ClientError::InvalidArgument("HKDF output shorter than 16 bytes".to_owned())
    })?;
    bytes.copy_from_slice(slice);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = tearleads_core::encode_lower_hex(&bytes);
    let p1 = hex.get(0..8).unwrap_or_default();
    let p2 = hex.get(8..12).unwrap_or_default();
    let p3 = hex.get(12..16).unwrap_or_default();
    let p4 = hex.get(16..20).unwrap_or_default();
    let p5 = hex.get(20..32).unwrap_or_default();
    Ok(format!("{p1}-{p2}-{p3}-{p4}-{p5}"))
}

fn derive_with_prk(
    prk: &[u8; 32],
    domain: PurgeReplacementDomain,
    previous_id: &str,
) -> Result<String, ClientError> {
    let domain_bytes = domain.as_str().as_bytes();
    let prev_bytes = previous_id.as_bytes();
    for attempt in 0_u16..256 {
        let attempt_byte = [u8::try_from(attempt).unwrap_or(0)];
        let info = if attempt == 0 {
            encode_length_prefixed(&[domain_bytes, prev_bytes])?
        } else {
            encode_length_prefixed(&[domain_bytes, prev_bytes, &attempt_byte])?
        };
        let okm = hkdf_sha256_expand(prk, &info, 16)
            .map_err(|err| ClientError::InvalidArgument(err.to_string()))?;
        let derived = format_uuid_v4(okm.as_slice())?;
        if derived != previous_id {
            return Ok(derived);
        }
    }
    Err(ClientError::InvalidArgument(
        "Could not derive a fresh purge replacement identifier".to_owned(),
    ))
}

/// Derives one deterministic replacement `UUIDv4` for `previous_id` under
/// `organization_id` and `secret`.
///
/// # Errors
/// Returns [`ClientError::InvalidArgument`] if `secret` is empty.
pub fn derive_purge_replacement_id(
    domain: PurgeReplacementDomain,
    organization_id: &str,
    previous_id: &str,
    secret: &[u8],
) -> Result<String, ClientError> {
    if secret.is_empty() {
        return Err(ClientError::InvalidArgument(
            "Purge replacement ID derivation requires a non-empty secret".to_owned(),
        ));
    }
    let salt = encode_length_prefixed(&[HKDF_SALT_PREFIX.as_bytes(), organization_id.as_bytes()])?;
    let prk = hkdf_sha256_extract(&salt, secret);
    derive_with_prk(&prk, domain, previous_id)
}

/// Derives a batch of replacement `UUIDv4` identifiers under one shared
/// `(organization_id, secret)` HKDF-SHA256 extraction.
///
/// # Errors
/// Returns [`ClientError::InvalidArgument`] if `secret` is empty.
pub fn derive_purge_replacement_ids_batch(
    organization_id: &str,
    secret: &[u8],
    items: &[(PurgeReplacementDomain, &str)],
) -> Result<Vec<String>, ClientError> {
    if secret.is_empty() {
        return Err(ClientError::InvalidArgument(
            "Purge replacement ID derivation requires a non-empty secret".to_owned(),
        ));
    }
    let salt = encode_length_prefixed(&[HKDF_SALT_PREFIX.as_bytes(), organization_id.as_bytes()])?;
    let prk = hkdf_sha256_extract(&salt, secret);
    let mut out = Vec::with_capacity(items.len());
    for &(domain, previous_id) in items {
        out.push(derive_with_prk(&prk, domain, previous_id)?);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_deterministic_rfc4122_v4_uuids_and_separates_domains() {
        let secret = [0x42_u8; 32];
        let c1 = derive_purge_replacement_id(
            PurgeReplacementDomain::Container,
            "org-1",
            "00000000-0000-4000-8000-000000000001",
            &secret,
        )
        .unwrap();
        let c1_repeat = derive_purge_replacement_id(
            PurgeReplacementDomain::Container,
            "org-1",
            "00000000-0000-4000-8000-000000000001",
            &secret,
        )
        .unwrap();
        let d1 = derive_purge_replacement_id(
            PurgeReplacementDomain::Document,
            "org-1",
            "00000000-0000-4000-8000-000000000001",
            &secret,
        )
        .unwrap();

        assert_eq!(c1, c1_repeat);
        assert_ne!(c1, d1);
        assert_eq!(c1.len(), 36);
        assert_eq!(&c1[14..15], "4");
        assert!(matches!(&c1[19..20], "8" | "9" | "a" | "b"));

        let batch = derive_purge_replacement_ids_batch(
            "org-1",
            &secret,
            &[
                (
                    PurgeReplacementDomain::Container,
                    "00000000-0000-4000-8000-000000000001",
                ),
                (
                    PurgeReplacementDomain::Document,
                    "00000000-0000-4000-8000-000000000001",
                ),
            ],
        )
        .unwrap();
        assert_eq!(batch, vec![c1, d1]);

        // Known-answer vectors pinned from packages/client-sdk/src/workflows/sync/purgeReplacementIds.test.ts.
        let kat_secret: [u8; 32] = std::array::from_fn(|idx| u8::try_from(idx + 1).unwrap());
        let kat_org = "11111111-1111-4111-8111-111111111111";
        let kat_prev = "22222222-2222-4222-8222-222222222222";
        assert_eq!(
            derive_purge_replacement_id(
                PurgeReplacementDomain::Container,
                kat_org,
                kat_prev,
                &kat_secret
            )
            .unwrap(),
            "a9461b12-c486-463f-ad52-a266a72a5b12"
        );
        assert_eq!(
            derive_purge_replacement_id(
                PurgeReplacementDomain::Document,
                kat_org,
                kat_prev,
                &kat_secret
            )
            .unwrap(),
            "e95539bd-8690-4c1b-8b00-b32dd868e61a"
        );
    }

    #[test]
    fn rejects_empty_secret() {
        let err =
            derive_purge_replacement_id(PurgeReplacementDomain::Container, "org-1", "prev", &[])
                .unwrap_err();
        assert!(err.to_string().contains("non-empty secret"));
    }
}
