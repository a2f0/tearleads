//! Property and fuzz harnesses for container path access monotonicity,
//! access-manifest checkpoint rollback/equivocation invariants, and arbitrary
//! untrusted `ArtifactJson` keying inputs.

use tearleads_core::keying::container::access::{
    AccessManifestCheckpointPath, AccessManifestLink, Cited, check_access_manifest_local_checkpoint,
};
use tearleads_core::keying::container::grants::{
    ContainerPath, assert_container_path_integrity, container_access_level_rank,
    container_access_level_value_rank, require_container_path_user_access,
    resolve_container_path_user_access_level,
};
use tearleads_core::keying::enums::ContainerAccessLevel;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode, read_artifact};
use tearleads_proto::Message as _;
use tearleads_proto::v1::{
    AccessManifestSource, ArtifactJson, JsValueKind, JsValueNote, NormalizeUserDeviceStateRequest,
    ReadAccessManifestRequest, RpcRequest, RpcResponse, VerifyAccessEventRequest,
};

fn level_str(code: u8) -> Option<&'static str> {
    match code % 4 {
        1 => Some("read"),
        2 => Some("write"),
        3 => Some("admin"),
        _ => None,
    }
}

fn level_enum(code: u8) -> ContainerAccessLevel {
    match code % 3 {
        0 => ContainerAccessLevel::Read,
        1 => ContainerAccessLevel::Write,
        _ => ContainerAccessLevel::Admin,
    }
}

fn build_container_path_json(levels: &[Option<&str>]) -> String {
    let mut entries = Vec::with_capacity(levels.len());
    for (idx, level) in levels.iter().enumerate() {
        let container_id = format!("c{idx}");
        let manifest_hash = format!("{idx:064x}");
        let (parent_id, parent_hash) = if idx == 0 {
            (serde_json::Value::Null, serde_json::Value::Null)
        } else {
            (
                serde_json::Value::String(format!("c{}", idx - 1)),
                serde_json::Value::String(format!("{:064x}", idx - 1)),
            )
        };
        let grants = match level {
            Some(lvl) => serde_json::json!([
                {
                    "subjectType": "user",
                    "subjectId": "alice",
                    "accessLevel": lvl,
                }
            ]),
            None => serde_json::json!([]),
        };
        entries.push(serde_json::json!({
            "manifestHash": manifest_hash,
            "principals": [],
            "state": {
                "containerId": container_id,
                "directGrants": grants,
                "organizationId": "org-1",
                "parentContainerId": parent_id,
                "parentManifestHash": parent_hash,
                "systemSlot": null
            }
        }));
    }
    serde_json::Value::Array(entries).to_string()
}

#[test]
fn fuzz_container_path_access_monotonicity() {
    bolero::check!().with_type::<(Vec<u8>, u8, u8)>().for_each(
        |(raw_levels, extra_level_byte, required_byte)| {
            if raw_levels.is_empty() {
                return;
            }
            let base_levels: Vec<Option<&str>> =
                raw_levels.iter().take(8).map(|&b| level_str(b)).collect();
            let mut extended_levels = base_levels.clone();
            extended_levels.push(level_str(*extra_level_byte));

            let base_artifact = ArtifactJson {
                json: build_container_path_json(&base_levels),
                notes: Vec::new(),
            };
            let ext_artifact = ArtifactJson {
                json: build_container_path_json(&extended_levels),
                notes: Vec::new(),
            };
            let user_artifact = ArtifactJson {
                json: "\"alice\"".to_owned(),
                notes: Vec::new(),
            };
            let required = level_enum(*required_byte);

            let base_rank = read_artifact(Some(&base_artifact), "path", |path_val| {
                read_artifact(Some(&user_artifact), "user", |user_val| {
                    let path = ContainerPath::read(path_val)?;
                    assert_container_path_integrity(path.entries(), "container")?;
                    let resolved =
                        resolve_container_path_user_access_level(path.entries(), user_val, None)?;
                    let rank = resolved.map_or(0, container_access_level_value_rank);
                    let req_res = require_container_path_user_access(
                        path.entries(),
                        "container",
                        required,
                        user_val,
                        None,
                    );
                    if rank >= container_access_level_rank(required) {
                        assert!(req_res.is_ok(), "rank {rank} must satisfy {required:?}");
                    } else {
                        assert_eq!(
                            req_res.unwrap_err().kind,
                            KeyingRefusalKind::Verification(KeyingVerificationCode::Unauthorized)
                        );
                    }
                    Ok(rank)
                })
                .expect("user artifact is valid")
            })
            .expect("path artifact is valid")
            .expect("base path verification must succeed");

            let ext_rank = read_artifact(Some(&ext_artifact), "path", |path_val| {
                read_artifact(Some(&user_artifact), "user", |user_val| {
                    let path = ContainerPath::read(path_val)?;
                    assert_container_path_integrity(path.entries(), "container")?;
                    let resolved =
                        resolve_container_path_user_access_level(path.entries(), user_val, None)?;
                    Ok(resolved.map_or(0, container_access_level_value_rank))
                })
                .expect("user artifact is valid")
            })
            .expect("extended path artifact is valid")
            .expect("extended path verification must succeed");

            // Extending a container path never decreases the user's effective access rank.
            assert!(
                ext_rank >= base_rank,
                "path access monotonicity violated: base={base_rank}, extended={ext_rank}"
            );
        },
    );
}

#[test]
fn fuzz_access_manifest_checkpoint_rollback_and_equivocation() {
    bolero::check!()
        .with_type::<(u16, u16, bool, bool)>()
        .for_each(|(raw_cp_epoch, raw_cur_epoch, same_hash, good_prev_hash)| {
            let cp_epoch = u32::from(*raw_cp_epoch % 500) + 1;
            let cur_epoch = u32::from(*raw_cur_epoch % 500) + 1;
            let cp_hash = "a".repeat(64);
            let other_hash = "b".repeat(64);
            let cur_hash = if *same_hash {
                cp_hash.as_str()
            } else {
                other_hash.as_str()
            };
            let prev_hash = if *good_prev_hash {
                cp_hash.as_str()
            } else {
                other_hash.as_str()
            };

            let checkpoint_json = format!(
                "{{\"epoch\":{cp_epoch},\"manifestHash\":\"{cp_hash}\",\
                 \"objectId\":\"obj-1\",\"objectKind\":\"container\",\"organizationId\":\"org-1\"}}"
            );
            let checkpoint_artifact = ArtifactJson {
                json: checkpoint_json,
                notes: Vec::new(),
            };

            let current = AccessManifestLink {
                object_kind: Cited::Text("container"),
                object_id: Cited::Text("obj-1"),
                organization_id: Cited::Text("org-1"),
                epoch: Some(f64::from(cur_epoch)),
                manifest_hash: Cited::Text(cur_hash),
                previous_manifest_hash: Cited::Text(prev_hash),
            };

            let outcome = read_artifact(Some(&checkpoint_artifact), "checkpoint", |cp_val| {
                let path = AccessManifestCheckpointPath {
                    local_checkpoint: cp_val,
                    predecessors: &[],
                    resume: None,
                    more: false,
                };
                check_access_manifest_local_checkpoint(&current, &path)
            })
            .expect("checkpoint artifact is valid JSON");

            if cur_epoch < cp_epoch {
                assert_eq!(
                    outcome.unwrap_err().kind,
                    KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
                );
            } else if cur_epoch == cp_epoch {
                if *same_hash {
                    assert!(outcome.is_ok());
                } else {
                    assert_eq!(
                        outcome.unwrap_err().kind,
                        KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation)
                    );
                }
            } else if cur_epoch == cp_epoch + 1 && *good_prev_hash {
                assert!(outcome.is_ok());
            } else {
                assert_eq!(
                    outcome.unwrap_err().kind,
                    KeyingRefusalKind::Verification(KeyingVerificationCode::StalePredecessor)
                );
            }
        });
}

pub(crate) fn check_keying_artifact_verifiers(input: &(String, Vec<String>, u8, Vec<u8>)) {
    let (json, note_path, kind_byte, utf16) = input;
    let kind = match kind_byte % 8 {
        0 => JsValueKind::Undefined,
        1 => JsValueKind::NegativeZero,
        2 => JsValueKind::NonFiniteNumber,
        3 => JsValueKind::NotJson,
        4 => JsValueKind::IllFormedString,
        5 => JsValueKind::IllFormedKey,
        6 => JsValueKind::HiddenKey,
        _ => JsValueKind::TooDeep,
    };
    let artifact = ArtifactJson {
        json: json.clone(),
        notes: vec![JsValueNote {
            path: note_path.iter().take(4).cloned().collect(),
            kind: kind.into(),
            utf16: utf16.iter().take(16).copied().collect(),
        }],
    };

    let requests = [
        (
            "tearleads.core.v1.ContainerKeyingService/ReadAccessManifest",
            ReadAccessManifestRequest {
                source: Some(AccessManifestSource {
                    manifest: Some(artifact.clone()),
                    detached_manifest_hash: None,
                }),
                expected_manifest_hash: None,
            }
            .encode_to_vec(),
        ),
        (
            "tearleads.core.v1.ContainerKeyingService/VerifyAccessEvent",
            VerifyAccessEventRequest {
                event: Some(artifact.clone()),
                ..VerifyAccessEventRequest::default()
            }
            .encode_to_vec(),
        ),
        (
            "tearleads.core.v1.UserDeviceStateService/NormalizeUserDeviceState",
            NormalizeUserDeviceStateRequest {
                state: Some(artifact),
                signed: true,
            }
            .encode_to_vec(),
        ),
    ];

    for (method, payload) in requests {
        let envelope = RpcRequest {
            method: method.to_owned(),
            payload,
        };
        let raw = tearleads_core::dispatch_bytes(&envelope.encode_to_vec());
        let decoded = RpcResponse::decode(raw.as_slice())
            .expect("keying RPC must always return a decodable RpcResponse");
        assert!(decoded.result.is_some());
    }
}

#[test]
fn fuzz_keying_artifact_verifiers_arbitrary_json_and_notes() {
    bolero::check!()
        .with_type::<(String, Vec<String>, u8, Vec<u8>)>()
        .for_each(check_keying_artifact_verifiers);
}

#[test]
fn fuzz_document_peer_claim_parser_and_hkdf_derivation() {
    use tearleads_core::keying::document::peer_claim::{
        derive_peer_claim_peer_id, encode_signed_document_peer_claim,
        parse_signed_document_peer_claim,
    };

    bolero::check!()
        .with_type::<(String, String, String, Vec<u8>)>()
        .for_each(|(raw_json, doc_id, salt, key_bytes)| {
            if let Ok(parsed) = parse_signed_document_peer_claim(raw_json) {
                let reencoded = encode_signed_document_peer_claim(&parsed)
                    .expect("parsed signed peer claim must re-encode cleanly");
                let reparsed = parse_signed_document_peer_claim(&reencoded)
                    .expect("re-encoded peer claim must re-parse cleanly");
                assert_eq!(parsed, reparsed);
            }
            if let Ok(peer_id) = derive_peer_claim_peer_id(key_bytes, doc_id, salt) {
                assert_ne!(peer_id, 0, "HKDF peer_id must never be 0");
                assert_eq!(
                    derive_peer_claim_peer_id(key_bytes, doc_id, salt).unwrap(),
                    peer_id
                );
            }
        });
}
