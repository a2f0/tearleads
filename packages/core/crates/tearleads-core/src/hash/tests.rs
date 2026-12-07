//! Published vectors (FIPS 180-4, RFC 4231, RFC 5869) and the vectors of the
//! `@tearleads/crypto` derivations that moved onto this module.

use super::*;
use crate::encode_lower_hex;

fn unhex(hex: &str) -> Vec<u8> {
    hex.as_bytes()
        .chunks(2)
        .map(|pair| u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn pattern(length: usize, multiplier: usize, offset: usize) -> Vec<u8> {
    (0..length)
        .map(|index| u8::try_from((index * multiplier + offset) & 0xff).unwrap())
        .collect()
}

fn hmac_hex(key: &[u8], data: &[u8]) -> String {
    encode_lower_hex(hmac_sha256(key, data).unwrap().as_slice())
}

fn hkdf_hex(ikm: &[u8], salt: &[u8], info: &[u8], length: usize) -> String {
    encode_lower_hex(&hkdf_sha256(ikm, salt, info, length).unwrap())
}

fn stream_digest(parts: &[&[u8]]) -> [u8; SHA256_OUTPUT_LEN] {
    let mut state = Zeroizing::new(Vec::new());
    for part in parts {
        state = sha256_stream_update(&state, part).unwrap();
    }
    sha256_stream_finalize(&state, &[]).unwrap()
}

#[test]
fn sha256_matches_fips_180_4_vectors() {
    let vectors: [(&[u8], &str); 4] = [
        (
            b"",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        ),
        (
            b"abc",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        ),
        (
            b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
        ),
        (
            b"abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu",
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
        ),
    ];
    for (message, digest) in vectors {
        assert_eq!(encode_lower_hex(&sha256_bytes(message)), digest);
    }
    assert_eq!(
        encode_lower_hex(&sha256_bytes(&vec![b'a'; 1_000_000])),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

#[test]
fn hmac_sha256_matches_rfc_4231_vectors() {
    assert_eq!(
        hmac_hex(&[0x0b; 20], b"Hi There"),
        "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
    );
    assert_eq!(
        hmac_hex(b"Jefe", b"what do ya want for nothing?"),
        "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
    );
    assert_eq!(
        hmac_hex(&[0xaa; 20], &[0xdd; 50]),
        "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"
    );
    assert_eq!(
        hmac_hex(
            &unhex("0102030405060708090a0b0c0d0e0f10111213141516171819"),
            &[0xcd; 50]
        ),
        "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"
    );
    // Test case 5 publishes the tag truncated to 128 bits.
    assert!(
        hmac_hex(&[0x0c; 20], b"Test With Truncation")
            .starts_with("a3b6167473100ee06e0c796c2955552b")
    );
    assert_eq!(
        hmac_hex(
            &[0xaa; 131],
            b"Test Using Larger Than Block-Size Key - Hash Key First"
        ),
        "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
    );
    assert_eq!(
        hmac_hex(
            &[0xaa; 131],
            b"This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."
        ),
        "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"
    );
}

#[test]
fn hkdf_sha256_matches_rfc_5869_vectors() {
    struct Case {
        ikm: Vec<u8>,
        salt: Vec<u8>,
        info: Vec<u8>,
        prk: &'static str,
        okm: &'static str,
    }
    let cases = [
        Case {
            ikm: vec![0x0b; 22],
            salt: unhex("000102030405060708090a0b0c"),
            info: unhex("f0f1f2f3f4f5f6f7f8f9"),
            prk: "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5",
            okm: "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
        },
        Case {
            ikm: (0x00..=0x4f).collect(),
            salt: (0x60..=0xaf).collect(),
            info: (0xb0..=0xff).collect(),
            prk: "06a6b88c5853361a06104c9ceb35b45cef760014904671014a193f40c15fc244",
            okm: "b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87",
        },
        // An empty salt is the RFC default of 32 zero bytes.
        Case {
            ikm: vec![0x0b; 22],
            salt: Vec::new(),
            info: Vec::new(),
            prk: "19ef24a32c717b167f33a91d6f648bdf96596776afdb6377ac434c1c293ccb04",
            okm: "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
        },
    ];
    for case in cases {
        let length = case.okm.len() / 2;
        let prk = hkdf_sha256_extract(&case.salt, &case.ikm);
        assert_eq!(encode_lower_hex(prk.as_slice()), case.prk);
        assert_eq!(
            encode_lower_hex(&hkdf_sha256_expand(prk.as_slice(), &case.info, length).unwrap()),
            case.okm
        );
        assert_eq!(
            hkdf_hex(&case.ikm, &case.salt, &case.info, length),
            case.okm
        );
    }
    assert_eq!(
        hkdf_sha256_extract(&[], &[0x0b; 22]),
        hkdf_sha256_extract(&[0; 32], &[0x0b; 22])
    );
}

#[test]
fn hkdf_sha256_bounds_its_output_and_pseudorandom_key() {
    assert!(hkdf_sha256(b"ikm", b"salt", b"info", 0).unwrap().is_empty());
    assert_eq!(
        hkdf_sha256(b"ikm", b"salt", b"info", HKDF_SHA256_MAX_OUTPUT_LEN)
            .unwrap()
            .len(),
        HKDF_SHA256_MAX_OUTPUT_LEN
    );
    let too_long =
        CoreError::InvalidArgument("HKDF-SHA256 output must be at most 8160 bytes".to_owned());
    assert_eq!(
        hkdf_sha256(b"ikm", b"salt", b"info", HKDF_SHA256_MAX_OUTPUT_LEN + 1).unwrap_err(),
        too_long
    );
    assert_eq!(
        hkdf_sha256_expand(&[7; 32], b"info", HKDF_SHA256_MAX_OUTPUT_LEN + 1).unwrap_err(),
        too_long
    );
    // Refused before any output is allocated: this length cannot be allocated.
    assert_eq!(
        hkdf_sha256(b"ikm", b"salt", b"info", usize::MAX).unwrap_err(),
        too_long
    );
    assert_eq!(
        hkdf_sha256_expand(&[7; 31], b"info", 32).unwrap_err(),
        CoreError::InvalidArgument(
            "HKDF-SHA256 pseudorandom key must be at least 32 bytes".to_owned()
        )
    );
    // A longer output extends a shorter one: each is a prefix of the stream.
    let long = hkdf_sha256(b"ikm", b"salt", b"info", 96).unwrap();
    let short = hkdf_sha256(b"ikm", b"salt", b"info", 40).unwrap();
    assert_eq!(long.get(..40), Some(short.as_slice()));
}

#[test]
fn stream_matches_one_shot_at_every_split() {
    let data = pattern(200, 31, 7);
    for length in 0..=data.len() {
        let message = &data[..length];
        let expected = sha256_bytes(message);
        for split in 0..=length {
            let (head, tail) = message.split_at(split);
            assert_eq!(stream_digest(&[head, tail]), expected);
            let state = sha256_stream_update(&[], head).unwrap();
            assert_eq!(sha256_stream_finalize(&state, tail).unwrap(), expected);
        }
    }
}

#[test]
fn stream_matches_one_shot_across_many_updates() {
    let data = pattern(200_000, 31, 7);
    let expected = sha256_bytes(&data);
    assert_eq!(
        encode_lower_hex(&expected),
        "8f9d1bf454d63cd9fc6edbe8f3f2331cc1f9b195c7ec90533717bf243ae966c7"
    );
    for chunk in [1, 63, 64, 65, 4096, 65_537] {
        let parts: Vec<&[u8]> = data.chunks(chunk).collect();
        assert_eq!(stream_digest(&parts), expected, "chunk size {chunk}");
    }
    assert_eq!(sha256_stream_finalize(&[], &data).unwrap(), expected);
    assert_eq!(
        encode_lower_hex(&stream_digest(&[b"a".repeat(1_000_000).as_slice()])),
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
}

#[test]
fn stream_state_encodes_the_block_count_and_buffered_bytes() {
    let fresh = sha256_stream_update(&[], &[]).unwrap();
    assert_eq!(fresh.len(), SHA256_STREAM_STATE_LEN);
    let fresh_array = <&SerializedState<Sha256>>::try_from(fresh.as_slice()).unwrap();
    assert_eq!(sha256_stream_position(fresh_array), Some((0, 0)));

    for (length, blocks, buffered) in [(1, 0, 1), (63, 0, 63), (64, 1, 0), (200, 3, 8)] {
        let state = sha256_stream_update(&[], &pattern(length, 3, 1)).unwrap();
        let array = <&SerializedState<Sha256>>::try_from(state.as_slice()).unwrap();
        assert_eq!(sha256_stream_position(array), Some((blocks, buffered)));
    }
}

#[test]
fn stream_refuses_a_malformed_state() {
    let malformed = |message: &str| CoreError::InvalidArgument(message.to_owned());
    let state = sha256_stream_update(&[], b"abc").unwrap();

    for length in [1, SHA256_STREAM_STATE_LEN - 1, SHA256_STREAM_STATE_LEN + 1] {
        let wrong = vec![0_u8; length];
        let expected = malformed("SHA-256 stream state must be empty or 104 bytes");
        assert_eq!(sha256_stream_update(&wrong, b"x").unwrap_err(), expected);
        assert_eq!(sha256_stream_finalize(&wrong, b"x").unwrap_err(), expected);
    }

    // The buffered count must stay below one block.
    let mut overfull = state.to_vec();
    overfull[40] = 64;
    // Bytes past the buffered count must be zero.
    let mut dirty = state.to_vec();
    dirty[103] = 1;
    for forged in [overfull, dirty] {
        let expected = malformed("SHA-256 stream state is malformed");
        assert_eq!(sha256_stream_update(&forged, b"x").unwrap_err(), expected);
        assert_eq!(sha256_stream_finalize(&forged, b"x").unwrap_err(), expected);
    }
}

#[test]
fn stream_refuses_a_block_count_past_the_message_length_limit() {
    let limit = CoreError::InvalidArgument(
        "SHA-256 stream exceeds the SHA-256 message length limit".to_owned(),
    );
    let with_blocks = |blocks: u64| {
        let mut state = sha256_stream_update(&[], &[]).unwrap().to_vec();
        state[32..40].copy_from_slice(&blocks.to_le_bytes());
        state
    };

    for blocks in [SHA256_STREAM_MAX_BLOCKS + 1, u64::MAX] {
        let forged = with_blocks(blocks);
        assert_eq!(sha256_stream_update(&forged, b"").unwrap_err(), limit);
        assert_eq!(sha256_stream_finalize(&forged, b"").unwrap_err(), limit);
    }

    // At the limit the stream still finalizes, but cannot take another block.
    let full = with_blocks(SHA256_STREAM_MAX_BLOCKS);
    assert!(sha256_stream_finalize(&full, &[0; 63]).is_ok());
    assert_eq!(sha256_stream_update(&full, &[0; 64]).unwrap_err(), limit);
    assert_eq!(sha256_stream_finalize(&full, &[0; 64]).unwrap_err(), limit);
}

/// `sha256Hex`, `hmacSha256`, and `hkdfSha256` in `seedDerivation.ts`.
#[test]
fn matches_crypto_seed_derivation_vectors() {
    assert_eq!(
        encode_lower_hex(&sha256_bytes(b"tearleads continuity seed")),
        "4ab3bcab0a0c168917583b414dd7249a925f2f382eeb9823c0ca080ad96df333"
    );
    assert_eq!(
        encode_lower_hex(&sha256_bytes(&[0, 1, 2, 3, 254, 255])),
        "7ea646958715ed687aa9ac2f5d785feb1a93411f4f25fdd6c7fcc6ab07fdf0e3"
    );
    assert_eq!(
        hmac_hex(&[0x42; 32], b"tearleads.continuity/root-1/folder/Family"),
        "ef84d558a9ab1eb0f10b7ef1c488604343e2bdd690d9b459f7e7d3fe3d7aa074"
    );
    assert_eq!(
        hmac_hex(&[0x42; 32], &[9, 8, 7]),
        "73894731ac83485aad3aa80370efb89690a4035329cd2855df5f124760fb74e4"
    );
    assert_eq!(
        hkdf_hex(
            &pattern(32, 7, 0),
            b"tearleads.continuity/member-recovery-key/v1",
            b"contact-rosa-reyes",
            32
        ),
        "eb03773624f04e91ce9593c5b00ed7901e8f8af2c7957eb50d6574e8ef72eaa9"
    );
    // The `tearleads` command line's local store key.
    assert_eq!(
        hkdf_hex(
            &[7; 64],
            b"tearleads.cli.local-storage.hkdf-salt.v1",
            b"tearleads.cli.local-storage.sqlite-key.v1:production",
            32
        ),
        "989885c181f29d652e1b9b7a8e25e99d77af5ec2c9d2df2d182f0be138b5d3fd"
    );
}

/// The organization system slot labels: a slot is `sys_v1_` then the
/// unpadded base64url of the label's digest.
#[test]
fn matches_crypto_organization_system_slot_vectors() {
    let vectors = [
        (
            "tearleads.organization-roster-profiles",
            "243dfcfddfe8f07668113d86ecaea06b45e8a7aaa34ea4f4875c387dbd912b87",
        ),
        (
            "tearleads.organization-trash",
            "40dea2c17662efa27963e41e1b67c2a85b9feb8f5ce3f85cc1f982c5c79a2c33",
        ),
        (
            "tearleads.organization-metadata",
            "bcf816126418ee9c048152e2ae0189dccf49ddeb2e6b9631b35b7417490207ca",
        ),
    ];
    for (namespace, digest) in vectors {
        let label = format!(
            r#"{{"namespace":"{namespace}","organizationId":"00000000-0000-4000-8000-000000000001","version":1}}"#
        );
        assert_eq!(encode_lower_hex(&sha256_bytes(label.as_bytes())), digest);
    }
}

/// `userKeyEpoch.ts` and `devicePairingDescriptor.ts`.
#[test]
fn matches_crypto_user_device_key_vectors() {
    let secret = pattern(32, 13, 1);
    let salt = b"tearleads.user-key-epoch.hkdf-salt.v1";
    let vectors: [(&[u8], usize, &str); 4] = [
        (
            b"tearleads.user-key-epoch.ml-kem1024-encapsulation-seed.v1",
            64,
            "b89fc904c3fb1166074f5e33acd43e2e7c1ced6fc2e9f8aef51a948b545c3eea66f4a7e322f25ee1201a6a97827a4d72637802270e3a2bae8dc40ff4ccf2f997",
        ),
        (
            b"tearleads.user-key-epoch.keyring-seal.aes-256-gcm.v1",
            32,
            "e827f2e7f971a3dc32f558186ce26a32d86c16b6b96652a291d401768901040e",
        ),
        (
            b"tearleads.user-key-epoch.device-label.aes-256-gcm.v1",
            32,
            "33653c00a7a8baab8888233bdbaa7c6fb25fc498f95f322929e595eb25a9e2d8",
        ),
        (
            b"tearleads.user-key-epoch.device-descriptor.aes-256-gcm.v1",
            32,
            "db96a70646b9d6b0cdd474fc92891be75bb7e3d0a91fc8d31d87abe559280272",
        ),
    ];
    for (info, length, okm) in vectors {
        assert_eq!(hkdf_hex(&secret, salt, info, length), okm);
    }
    assert_eq!(
        hkdf_hex(
            &unhex("000102030405060708090a0b0c0d0e0f"),
            b"tearleads.device-pairing.descriptor.hkdf-salt.v1",
            b"tearleads.device-pairing.descriptor.aes-256-gcm.v1",
            32
        ),
        "dad09f2ab4cf96bec726a59db24e8e64d1dc6d224b858df59e94e30635d330eb"
    );
}

/// `devicePairing.ts`: the pairing commitment and the approval tag.
#[test]
fn matches_crypto_device_pairing_vectors() {
    let commitment = br#"{"domain":"tearleads.device-pairing.commitment","payload":{"deviceId":"device-1","encapsulationPublicKey":"a2Vt","pairingId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","signingPublicKey":"c2ln","version":1}}"#;
    assert_eq!(
        encode_lower_hex(&sha256_bytes(commitment)),
        "b001f209c3a216d144306f09aa12fe56caf4d4512b4bda05aa603bc10dba20b7"
    );
    let approval = br#"{"domain":"tearleads.device-pairing.approval","payload":{"headStateHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","pairingId":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","rootRecoveryPublicKey":"cmVjb3Zlcnk","rootSigningPublicKey":"cm9vdA","userId":"user-1","version":1}}"#;
    assert_eq!(
        hmac_hex(&unhex("000102030405060708090a0b0c0d0e0f"), approval),
        "b74a221d3b5dc4910e01029cffb9083676be4b0e66d3d2b1948182f758cee377"
    );
}

/// `documentContentKeyCommitment.ts`, `documentContentKeyTypes.ts`, and
/// `principalPolicyHistoryProgressProtection.ts`.
#[test]
fn matches_crypto_document_and_history_key_vectors() {
    let content_key = pattern(32, 17, 3);
    assert_eq!(
        encode_lower_hex(&sha256_bytes(&content_key)),
        "ba6cd1a2ce6f9e35b43c2b1df39404331d3c3bbececef613d02fcfacec8a0dee"
    );
    let seal_info = br#"{"domain":"tearleads.document-content-key-keyring.seal-key","payload":{"contentKeyEpoch":3,"objectId":"doc-1","objectKind":"document","version":1}}"#;
    assert_eq!(
        hkdf_hex(
            &content_key,
            b"tearleads.document.content-record-hkdf-salt",
            seal_info,
            32
        ),
        "a013be7dd7111df677c2f19b48b2f91f09522fb39a143e825cfd78c68504762d"
    );
    let progress = br#"["tearleads.principal-policy-history-progress.v3",1,"ctx",{"a":1}]"#;
    assert_eq!(
        hkdf_hex(
            &content_key,
            b"tearleads.principal-policy-history-progress.v3",
            &sha256_bytes(progress),
            32
        ),
        "7e0304201bd3ed5ebb7f372266748f3792831d568dd92ea387c78d763bbd0f2f"
    );
}
