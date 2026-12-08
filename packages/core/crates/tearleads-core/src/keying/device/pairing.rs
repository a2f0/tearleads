//! Device pairing: `devicePairing.ts` of `@tearleads/crypto`.
//!
//! A new device shows a token (a rendezvous id, a nonce, and a commitment to
//! its keys) out of the server's reach, signs its request with its own key,
//! and is answered with a tag only the holder of the nonce could compute.

use core::fmt;

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::hash::hmac_sha256;
use crate::keying::base64::decode_canonical_base64_of_length;
use crate::keying::limits::{
    ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES, ML_KEM1024_PUBLIC_KEY_BYTES,
};
use crate::keying::{
    Draft, JsRecord, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    canonical_text, refuse_error,
};

const TOKEN_PREFIX: &str = "tearleads-pair:v1:";
const REQUEST_DOMAIN: &str = "tearleads.device-pairing.request";
const APPROVAL_DOMAIN: &str = "tearleads.device-pairing.approval";
const SAS_ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/// `String.prototype.trim`: `text` without the white space and line
/// terminators ECMAScript strips, which are not Unicode's: a byte order mark
/// is one, and a next-line character is not.
#[must_use]
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|character: char| {
        matches!(
            character,
            '\u{9}'..='\u{d}'
                | ' '
                | '\u{a0}'
                | '\u{1680}'
                | '\u{2000}'..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
        )
    })
}

/// `text` trimmed and in lowercase, if that is `length` hex digits. Only an
/// ASCII letter lowercases to a hex digit, so lowering ASCII is all of
/// `toLowerCase()` that can matter.
///
/// The text may be a secret, the pairing nonce, so no copy is made of one
/// that is not hex of its length, and the copy made is wiped when dropped.
fn lower_hex(text: &str, length: usize) -> Option<Zeroizing<String>> {
    let trimmed = js_trim(text);
    let hex = trimmed.len() == length && trimmed.bytes().all(|byte| byte.is_ascii_hexdigit());
    hex.then(|| Zeroizing::new(trimmed.to_ascii_lowercase()))
}

fn hex_bytes(hex: &str) -> Zeroizing<Vec<u8>> {
    let nibble = |byte: u8| match byte {
        b'0'..=b'9' => byte - b'0',
        _ => byte.wrapping_sub(b'a').wrapping_add(10),
    };
    let (pairs, _) = hex.as_bytes().as_chunks::<2>();
    Zeroizing::new(
        pairs
            .iter()
            .map(|[high, low]| (nibble(*high) << 4) | nibble(*low))
            .collect(),
    )
}

/// What a pairing token holds, in lowercase hex. The nonce is a secret, so
/// every part is wiped when the token is dropped, and none is printed.
#[derive(Clone, PartialEq, Eq)]
pub struct DevicePairingToken {
    /// The rendezvous id: 32 hex digits.
    pub pairing_id: Zeroizing<String>,
    /// The pairing nonce: 32 hex digits. It never reaches the server.
    pub pairing_nonce_hex: Zeroizing<String>,
    /// The commitment to the new device's keys: 64 hex digits.
    pub commitment_hex: Zeroizing<String>,
}

impl fmt::Debug for DevicePairingToken {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DevicePairingToken")
            .finish_non_exhaustive()
    }
}

impl DevicePairingToken {
    /// The token of these parts, each trimmed and lowered, or `None` if one
    /// is not hex of its length.
    fn of(pairing_id: &str, pairing_nonce_hex: &str, commitment_hex: &str) -> Option<Self> {
        Some(Self {
            pairing_id: lower_hex(pairing_id, 32)?,
            pairing_nonce_hex: lower_hex(pairing_nonce_hex, 32)?,
            commitment_hex: lower_hex(commitment_hex, 64)?,
        })
    }
}

/// `parseDevicePairingToken`: the token a scanned or pasted text spells, or
/// `None` if it spells none.
#[must_use]
pub fn parse_device_pairing_token(raw: &str) -> Option<DevicePairingToken> {
    let remainder = js_trim(raw).strip_prefix(TOKEN_PREFIX)?;
    let mut parts = remainder.split(':');
    let (pairing_id, nonce, commitment) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    // A part is lowered and not trimmed: a space inside a token spells none.
    let untrimmed = |part: &str| js_trim(part).len() == part.len();
    DevicePairingToken::of(pairing_id, nonce, commitment)
        .filter(|_| untrimmed(pairing_id) && untrimmed(nonce) && untrimmed(commitment))
}

/// `formatDevicePairingToken`: the text of a token, for a QR code or for
/// copying.
///
/// # Errors
///
/// A plain error for a part that is not hex of its length.
pub fn format_device_pairing_token(
    pairing_id: &str,
    pairing_nonce_hex: &str,
    commitment_hex: &str,
) -> KeyingResult<Zeroizing<String>> {
    match DevicePairingToken::of(pairing_id, pairing_nonce_hex, commitment_hex) {
        Some(token) => {
            // Preallocate exact length inside `Zeroizing<String>` so writing the
            // nonce never triggers a heap reallocation that leaves an unwiped copy.
            let capacity = TOKEN_PREFIX.len()
                + token.pairing_id.len()
                + 1
                + token.pairing_nonce_hex.len()
                + 1
                + token.commitment_hex.len();
            let mut formatted = Zeroizing::new(String::with_capacity(capacity));
            formatted.push_str(TOKEN_PREFIX);
            formatted.push_str(&token.pairing_id);
            formatted.push(':');
            formatted.push_str(&token.pairing_nonce_hex);
            formatted.push(':');
            formatted.push_str(&token.commitment_hex);
            Ok(formatted)
        }
        None => refuse_error("Invalid device pairing token fields."),
    }
}

/// `formatDevicePairingSasCode`: the eight characters two people compare,
/// `XXXX-XXXX`, from the leading 40 bits of a pairing commitment.
///
/// # Errors
///
/// A plain error for a commitment that is not 64 hex digits.
pub fn format_device_pairing_sas_code(commitment_hex: &str) -> KeyingResult<String> {
    let Some(hex) = lower_hex(commitment_hex, 64) else {
        return refuse_error("Device pairing commitment must be 64 hex characters.");
    };
    let leading = hex_bytes(&hex)
        .iter()
        .take(5)
        .fold(0_u64, |bits, byte| (bits << 8) | u64::from(*byte));
    let mut code = String::with_capacity(9);
    for position in 0..8_u32 {
        if position == 4 {
            code.push('-');
        }
        let index = (leading >> (35 - 5 * position)) & 0x1f;
        let letter = usize::try_from(index)
            .ok()
            .and_then(|index| SAS_ALPHABET.get(index));
        code.extend(letter.map(|letter| char::from(*letter)));
    }
    Ok(code)
}

fn message(domain: &'static str, payload: Draft<'_>) -> KeyingResult<String> {
    canonical_text(Draft::object([
        ("domain", domain.into()),
        ("payload", payload),
    ]))
}

/// `verifyDevicePairingRequest`, without the signature mathematics: whether
/// a new device's request has keys and a self-signature of the right sizes
/// in canonical base64. If it has, the signature is recorded as an
/// obligation: the request holds exactly when it verifies.
///
/// # Errors
///
/// The serializer's refusal of a device id that canonical JSON cannot hold.
pub fn device_pairing_request(
    request: JsValue<'_>,
    obligations: &mut Obligations,
) -> KeyingResult<bool> {
    let Some(request) = request.as_record() else {
        return refuse_error("device pairing request must be an object");
    };
    let decoded = |key: &str, length: usize| {
        let text = request.get(key).well_formed_str()?;
        Some((text, decode_canonical_base64_of_length(text, length)?))
    };
    let keys = (
        decoded("signingPublicKey", ML_DSA87_PUBLIC_KEY_BYTES),
        decoded("encapsulationPublicKey", ML_KEM1024_PUBLIC_KEY_BYTES),
        decoded("selfSignature", ML_DSA87_SIGNATURE_BYTES),
    );
    let (Some((signing_text, signing_key)), Some((encapsulation_text, _)), Some((_, signature))) =
        keys
    else {
        return Ok(false);
    };
    let signed = message(
        REQUEST_DOMAIN,
        Draft::object([
            ("version", 1_u32.into()),
            ("deviceId", request.get("deviceId").into()),
            ("signingPublicKey", signing_text.into()),
            ("encapsulationPublicKey", encapsulation_text.into()),
        ]),
    )?;
    obligations.require(
        signature,
        signed.into_bytes(),
        &signing_key,
        KeyingRefusal::verification(
            KeyingVerificationCode::SignatureMismatch,
            "device pairing request signature is invalid",
        ),
    );
    Ok(true)
}

fn approval_message(approval: JsRecord<'_>) -> KeyingResult<String> {
    message(
        APPROVAL_DOMAIN,
        Draft::object([
            ("version", 1_u32.into()),
            ("pairingId", approval.get("pairingId").into()),
            ("userId", approval.get("userId").into()),
            (
                "rootSigningPublicKey",
                approval.get("rootSigningPublicKey").into(),
            ),
            (
                "rootRecoveryPublicKey",
                approval.get("rootRecoveryPublicKey").into(),
            ),
            ("headStateHash", approval.get("headStateHash").into()),
        ]),
    )
}

fn approval_tag(approval: JsValue<'_>, nonce_hex: &str) -> KeyingResult<Zeroizing<[u8; 32]>> {
    let Some(approval) = approval.as_record() else {
        return refuse_error("device pairing approval must be an object");
    };
    let nonce = hex_bytes(nonce_hex);
    hmac_sha256(&nonce, approval_message(approval)?.as_bytes())
        .map_err(|error| KeyingRefusal::error(error.to_string()))
}

/// `computeDevicePairingApprovalTag`: the HMAC-SHA-256 tag that
/// authenticates the approving device's root identity and committed head to
/// the new device, under the pairing nonce.
///
/// # Errors
///
/// A plain error for a nonce that is not 32 hex digits, then the
/// serializer's refusal of a field canonical JSON cannot hold.
pub fn device_pairing_approval_tag(
    approval: JsValue<'_>,
    pairing_nonce_hex: &str,
) -> KeyingResult<Zeroizing<[u8; 32]>> {
    let Some(nonce) = lower_hex(pairing_nonce_hex, 32) else {
        return refuse_error("Device pairing nonce must be 32 hex characters.");
    };
    approval_tag(approval, &nonce)
}

/// `verifyDevicePairingApprovalTag`: whether `approval_tag_hex` is the tag
/// of `approval` under the pairing nonce, compared in constant time. A nonce
/// or a tag that is not hex of its length verifies nothing.
///
/// # Errors
///
/// The serializer's refusal of a field canonical JSON cannot hold.
pub fn verify_device_pairing_approval_tag(
    approval: JsValue<'_>,
    pairing_nonce_hex: &str,
    approval_tag_hex: &str,
) -> KeyingResult<bool> {
    let nonce = lower_hex(pairing_nonce_hex, 32);
    let (Some(nonce), Some(provided)) = (nonce, lower_hex(approval_tag_hex, 64)) else {
        return Ok(false);
    };
    let Some(approval) = approval.as_record() else {
        return refuse_error("device pairing approval must be an object");
    };
    let signed = approval_message(approval)?;
    // The comparison is the HMAC implementation's, which is constant-time.
    let mut mac = Hmac::<Sha256>::new_from_slice(&hex_bytes(&nonce))
        .map_err(|_| KeyingRefusal::error("HMAC-SHA256 key was refused"))?;
    mac.update(signed.as_bytes());
    Ok(mac.verify_slice(&hex_bytes(&provided)).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_device_pairing_token_preallocates_exact_length_and_round_trips() {
        let pairing_id = "0123456789ABCDEF0123456789abcdef";
        let nonce = "FEDCBA9876543210fedcba9876543210";
        let commitment = "a".repeat(64);
        let formatted =
            format_device_pairing_token(pairing_id, nonce, &commitment).expect("valid token");
        assert_eq!(formatted.len(), TOKEN_PREFIX.len() + 32 + 1 + 32 + 1 + 64);
        assert_eq!(formatted.capacity(), formatted.len());

        let parsed = parse_device_pairing_token(&formatted).expect("round-trip parse");
        assert_eq!(*parsed.pairing_id, pairing_id.to_ascii_lowercase());
        assert_eq!(*parsed.pairing_nonce_hex, nonce.to_ascii_lowercase());
        assert_eq!(*parsed.commitment_hex, commitment);
    }
}
