//! Referenced heads, a chain's lookups, and device pairing held to the
//! TypeScript: each test replays a vector file `@tearleads/crypto` recorded.

use super::head::{
    ChainHistory, HistoryDevice, HistoryKeyEpoch, ReferencedUserDeviceHead,
    derive_user_recipient_key_epoch_id, normalize_referenced_user_device_heads,
    parse_user_recipient_key_epoch_id,
};
use super::pairing::{
    device_pairing_approval_tag, device_pairing_request, format_device_pairing_sas_code,
    format_device_pairing_token, parse_device_pairing_token, verify_device_pairing_approval_tag,
};
use super::vector_scene::{settle, spell_out};
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{
    Draft, JsRecord, JsValue, KeyingResult, KeyingVerificationCode, Obligations, refuse,
};

fn text<'t>(record: JsRecord<'t>, key: &str) -> &'t str {
    record
        .get(key)
        .as_string()
        .unwrap_or_else(|| panic!("{key} must be a string"))
        .as_str()
}

fn number(record: JsRecord<'_>, key: &str) -> f64 {
    record
        .get(key)
        .as_number()
        .unwrap_or_else(|| panic!("{key} must be a number"))
}

fn records<'t>(record: JsRecord<'t>, key: &str) -> Vec<JsRecord<'t>> {
    let items = record.get(key).as_array().expect(key);
    items
        .iter()
        .map(|item| item.as_record().expect("an object"))
        .collect()
}

/// A verified chain a vector holds, as its lookups read it.
fn history(progress: JsValue<'_>) -> ChainHistory {
    let progress = progress.as_record().expect("progress must be an object");
    let head = progress.get("head").as_record().expect("a head");
    ChainHistory {
        user_id: text(progress, "userId").to_owned(),
        head_version: number(head, "version"),
        head_key_epoch: number(head, "keyEpoch"),
        head_user_encryption_key_fingerprint: text(head, "userEncryptionKeyFingerprint").to_owned(),
        state_hashes: progress
            .get("stateHashes")
            .as_array()
            .expect("state hashes")
            .iter()
            .map(|hash| hash.as_string().expect("a hash").as_str().to_owned())
            .collect(),
        devices: records(progress, "devices")
            .into_iter()
            .map(|device| HistoryDevice {
                device_id: text(device, "deviceId").to_owned(),
                signing_key_fingerprint: text(device, "signingKeyFingerprint").to_owned(),
                added_version: number(device, "addedVersion"),
                removed_version: device.get("removedVersion").as_number(),
            })
            .collect(),
        key_epochs: records(progress, "keyEpochs")
            .into_iter()
            .map(|epoch| HistoryKeyEpoch {
                key_epoch: number(epoch, "keyEpoch"),
                user_encryption_key_fingerprint: text(epoch, "userEncryptionKeyFingerprint")
                    .to_owned(),
                opened_version: number(epoch, "openedVersion"),
            })
            .collect(),
    }
}

/// What the recorder's serializer answers for a string no canonical JSON
/// holds: the TypeScript returned it, and its vector records this.
fn ill_formed<T>(label: &str) -> KeyingResult<T> {
    refuse(
        KeyingVerificationCode::InvalidShape,
        format!("{label} must be well-formed Unicode"),
    )
}

fn count<'t>(number: usize) -> Draft<'t> {
    Draft::Json(u32::try_from(number).expect("a small count").into())
}

fn reference_operation<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "normalizeReferencedUserDeviceHead" => {
            Ok(ReferencedUserDeviceHead::normalize(args.value("value"))?.draft())
        }
        "normalizeReferencedUserDeviceHeads" => {
            let values = args.value("values").as_array().expect("values");
            let heads = normalize_referenced_user_device_heads(values.iter())?;
            Ok(Draft::Array(
                heads.iter().map(ReferencedUserDeviceHead::draft).collect(),
            ))
        }
        "deriveUserRecipientKeyEpochId" => {
            let reference = args.record("reference");
            Ok(derive_user_recipient_key_epoch_id(
                text(reference, "userId"),
                format!("{}", number(reference, "userKeyEpoch"))
                    .parse()
                    .expect("an epoch"),
                text(reference, "userDeviceStateHash"),
            )
            .into())
        }
        "parseUserRecipientKeyEpochId" => {
            let value = args.value("value").as_string().expect("an id");
            let Some(parsed) = parse_user_recipient_key_epoch_id(value.as_str()) else {
                return Ok(Draft::null());
            };
            if !value.is_well_formed() {
                return ill_formed("payload.userId");
            }
            Ok(Draft::object([
                ("userId", parsed.user_id.into()),
                ("userKeyEpoch", parsed.user_key_epoch.into()),
                ("userDeviceStateHash", parsed.user_device_state_hash.into()),
            ]))
        }
        other => chain_operation(other, args),
    }
}

fn chain_operation<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    let chain = history(args.value("progress"));
    match operation {
        "userDeviceChainMatchesReference" => {
            let reference = args.record("reference");
            Ok(chain
                .matches_reference(
                    text(reference, "userId"),
                    text(reference, "userDeviceStateHash"),
                    number(reference, "userKeyEpoch"),
                    text(reference, "keyFingerprint"),
                )
                .into())
        }
        "referencedUserDeviceHeadFromProgress" => {
            let Some(head_hash) = chain.state_hashes.last() else {
                return refuse(
                    KeyingVerificationCode::InvalidShape,
                    "user device chain progress has no head state hash",
                );
            };
            Ok(Draft::object([
                ("userId", chain.user_id.clone().into()),
                ("userDeviceStateHash", head_hash.clone().into()),
                ("userKeyEpoch", chain.head_key_epoch.into()),
                (
                    "keyFingerprint",
                    chain.head_user_encryption_key_fingerprint.clone().into(),
                ),
            ]))
        }
        "resolveUserDeviceSigner" => {
            let resolved = chain.resolve_signer(
                args.text("stateHash"),
                args.text("deviceId"),
                args.text("signingKeyFingerprint"),
            )?;
            let device = chain.devices[resolved.device].device_id.clone();
            Ok(Draft::object([
                ("deviceId", device.into()),
                ("version", count(resolved.version)),
            ]))
        }
        "assertUserDeviceChainExtendsCheckpoint" => {
            chain.assert_extends_checkpoint(args.value("checkpoint"))?;
            Ok(Draft::null())
        }
        "resolveUserEncryptionKey" => {
            let asked = args.value("keyEpoch").as_number();
            let Some(epoch) = chain.key_epoch(asked.unwrap_or(chain.head_key_epoch)) else {
                return Ok(Draft::null());
            };
            Ok(Draft::object([
                ("keyEpoch", epoch.key_epoch.into()),
                (
                    "userEncryptionKeyFingerprint",
                    epoch.user_encryption_key_fingerprint.clone().into(),
                ),
            ]))
        }
        other => panic!("no operation {other}"),
    }
}

#[test]
fn heads_and_lookups_answer_as_the_typescript_did() {
    let ran = replay(
        &spell_out(include_str!("../vectors/device/heads.jsonl")),
        reference_operation,
    );
    assert!(ran > 240, "{ran} vectors ran");
}

/// A string argument a vector gives, as the adapter passes one on: a string
/// with a lone surrogate is none of what these operations accept, and
/// crosses as the empty string.
fn passed(value: JsValue<'_>) -> &str {
    value.well_formed_str().unwrap_or("")
}

fn pairing_operation<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "parseDevicePairingToken" => {
            let Some(token) = parse_device_pairing_token(passed(args.value("raw"))) else {
                return Ok(Draft::null());
            };
            Ok(Draft::object([
                ("version", 1_u32.into()),
                ("pairingId", token.pairing_id.to_string().into()),
                (
                    "pairingNonceHex",
                    token.pairing_nonce_hex.to_string().into(),
                ),
                ("commitmentHex", token.commitment_hex.to_string().into()),
            ]))
        }
        "formatDevicePairingToken" => {
            let token = args.record("token");
            Ok(format_device_pairing_token(
                passed(token.get("pairingId")),
                passed(token.get("pairingNonceHex")),
                passed(token.get("commitmentHex")),
            )?
            .to_string()
            .into())
        }
        "formatDevicePairingSasCode" => {
            Ok(format_device_pairing_sas_code(passed(args.value("commitmentHex")))?.into())
        }
        "verifyDevicePairingRequest" => {
            let mut obligations = Obligations::new();
            let sized = device_pairing_request(args.value("request"), &mut obligations)?;
            let verified: KeyingResult<bool> = settle(&obligations, Ok(sized));
            Ok(verified.unwrap_or(false).into())
        }
        "computeDevicePairingApprovalTag" => {
            let approval = args.record("approval");
            let tag = device_pairing_approval_tag(
                args.value("approval"),
                passed(approval.get("pairingNonceHex")),
            )?;
            Ok(encode_lower_hex(tag.as_slice()).into())
        }
        "verifyDevicePairingApprovalTag" => {
            let approval = args.record("approval");
            Ok(verify_device_pairing_approval_tag(
                args.value("approval"),
                passed(approval.get("pairingNonceHex")),
                passed(approval.get("approvalTag")),
            )?
            .into())
        }
        other => panic!("no operation {other}"),
    }
}

#[test]
fn pairing_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/device/pairing.jsonl"),
        pairing_operation,
    );
    assert!(ran > 260, "{ran} vectors ran");
}
