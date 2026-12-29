#![allow(clippy::unwrap_used, clippy::expect_used)]

//! Root-identity `PoP` and `/auth/user-identity/:userId` JSON test helpers.

use serde_json::{Value, json};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::transparency::{UnsignedRootIdentityPop, sign_root_identity_pop};

use crate::auth::device_enrollment::RootKeyMaterial;
use crate::sync::hex_lower;

pub(crate) fn test_signed_root_identity_pop(
    api_origin: &str,
    user_id: &str,
    signing_pub: &[u8],
    signing_secret: &[u8],
    enc_pk: &[u8],
) -> Value {
    let unsigned = UnsignedRootIdentityPop::from_root_keys(
        user_id,
        api_origin,
        signing_pub,
        enc_pk,
        "2026-04-07T00:00:00.000Z",
    )
    .expect("valid test root_identity_pop inputs");
    let signed = sign_root_identity_pop(unsigned, signing_secret, &[], true)
        .expect("sign test root_identity_pop");
    serde_json::from_str(&signed.to_canonical_json().expect("canonical pop json"))
        .expect("parse test root_identity_pop json")
}

pub(crate) fn test_signed_user_identity_json(
    api_origin: &str,
    user_id: &str,
    signing_pub: &[u8],
    signing_secret: &[u8],
    enc_pk: &[u8],
) -> Value {
    let pop =
        test_signed_root_identity_pop(api_origin, user_id, signing_pub, signing_secret, enc_pk);
    json!({
        "userId": user_id,
        "signingPublicKey": encode_canonical_base64(signing_pub),
        "signingKeyFingerprint": hex_lower(&sha256_bytes(signing_pub)),
        "encapsulationPublicKey": encode_canonical_base64(enc_pk),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(enc_pk)),
        "rootIdentityPop": pop,
    })
}

pub(crate) fn test_signed_root_identity_json(
    api_origin: &str,
    user_id: &str,
    root: &RootKeyMaterial,
) -> Value {
    test_signed_user_identity_json(
        api_origin,
        user_id,
        &root.signing_public_key,
        &root.signing_secret_key,
        &root.recovery_public_key,
    )
}
