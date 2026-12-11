//! Device descriptors sealed by one implementation open in the other.
//!
//! `descriptor_sealed_by_rust.jsonl` holds what [`seal_user_device_descriptor`]
//! seals for each case, which `userDeviceDescriptorVectors.test.ts` opens with
//! `openUserDeviceDescriptor`; `descriptor_sealed_by_typescript.jsonl` holds
//! what `sealUserDeviceDescriptor` sealed, which this module opens. Each side
//! records its own file with `DEVICE_DESCRIPTOR_VECTORS=record`.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};

use crate::auth::device_keys::{
    UserDeviceDescriptor, UserDevicePlatform, open_user_device_descriptor,
    seal_user_device_descriptor,
};
use crate::blobs::PureRustBulkCrypto;
use crate::test_support::TestRng;

const RUST_SEALED: &str = include_str!("auth/vectors/descriptor_sealed_by_rust.jsonl");
const TYPESCRIPT_SEALED: &str = include_str!("auth/vectors/descriptor_sealed_by_typescript.jsonl");
const RUST_SEALED_PATH: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/src/auth/vectors/descriptor_sealed_by_rust.jsonl"
);
const USER_ID: &str = "0b5ad0c4-1e7f-4a3b-9c2d-5e6f7a8b9c0d";
const DEVICE_ID: &str = "7c3e9a1b-2d4f-4e6a-8b0c-1d2e3f4a5b6c";

/// The cases both implementations seal: `userDeviceDescriptorVectors.test.ts`
/// lists the same ones.
fn cases() -> Vec<(&'static str, u8, UserDeviceDescriptor)> {
    let descriptor = |platform, os: Option<&str>| UserDeviceDescriptor {
        platform,
        os: os.map(str::to_owned),
    };
    vec![
        (
            "a platform and operating system",
            0x11,
            descriptor(UserDevicePlatform::Ios, Some("iPadOS 19")),
        ),
        (
            "a platform alone",
            0x22,
            descriptor(UserDevicePlatform::Cli, None),
        ),
        (
            "an operating system outside ASCII",
            0x33,
            descriptor(UserDevicePlatform::Desktop, Some("\u{6f22}\u{5b57} OS")),
        ),
        (
            "the longest operating system",
            0x44,
            descriptor(UserDevicePlatform::Web, Some(&"x".repeat(64))),
        ),
    ]
}

fn descriptor_json(descriptor: &UserDeviceDescriptor) -> Value {
    json!({ "os": descriptor.os, "platform": descriptor.platform.as_str() })
}

fn vector_lines(text: &str) -> Vec<Value> {
    text.lines()
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn rust_sealed_text() -> String {
    let mut text = String::from(concat!(
        "# User device descriptors sealed by the Rust engine (seal_user_device_descriptor),\n",
        "# which packages/crypto opens in userDeviceDescriptorVectors.test.ts. Written by\n",
        "# auth_device_descriptor_vectors_tests.rs with DEVICE_DESCRIPTOR_VECTORS=record;\n",
        "# do not edit.\n",
    ));
    for (name, secret_byte, descriptor) in cases() {
        let secret = [secret_byte; 32];
        let sealed = seal_user_device_descriptor(
            &PureRustBulkCrypto,
            &mut TestRng(secret_byte),
            &secret,
            USER_ID,
            DEVICE_ID,
            &descriptor,
        )
        .unwrap();
        let line = json!({
            "name": name,
            "secret": encode_canonical_base64(&secret),
            "userId": USER_ID,
            "deviceId": DEVICE_ID,
            "descriptor": descriptor_json(&descriptor),
            "encryptedDescriptor": sealed,
        });
        text.push_str(&line.to_string());
        text.push('\n');
    }
    text
}

#[test]
fn the_rust_sealed_vectors_are_what_the_engine_seals() {
    let text = rust_sealed_text();
    if std::env::var("DEVICE_DESCRIPTOR_VECTORS").as_deref() == Ok("record") {
        std::fs::write(RUST_SEALED_PATH, &text).unwrap();
        return;
    }
    assert_eq!(RUST_SEALED, text);
}

#[test]
fn a_descriptor_typescript_sealed_opens_in_rust() {
    let vectors = vector_lines(TYPESCRIPT_SEALED);
    let expected: Vec<Value> = cases()
        .iter()
        .map(|(name, _, descriptor)| json!([name, descriptor_json(descriptor)]))
        .collect();
    let recorded: Vec<Value> = vectors
        .iter()
        .map(|v| json!([v["name"], v["descriptor"]]))
        .collect();
    assert_eq!(recorded, expected, "the TypeScript file seals these cases");

    for vector in &vectors {
        let secret: [u8; 32] = decode_canonical_base64(vector["secret"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let user_id = vector["userId"].as_str().unwrap();
        let device_id = vector["deviceId"].as_str().unwrap();
        let sealed = vector["encryptedDescriptor"].as_str().unwrap();
        let opened =
            open_user_device_descriptor(&PureRustBulkCrypto, &secret, user_id, device_id, sealed)
                .unwrap();
        assert_eq!(descriptor_json(&opened), vector["descriptor"], "{vector}");
        // The sealing binds the device: another's id does not open it.
        assert!(
            open_user_device_descriptor(&PureRustBulkCrypto, &secret, user_id, USER_ID, sealed)
                .is_err()
        );
    }
}
