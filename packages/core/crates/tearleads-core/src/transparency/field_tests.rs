//! Every field of every artifact of the transparency log is read, and a bad
//! one is refused by its own name.

use serde_json::{Map, Value, json};

use super::envelope_tests::{SHARD_LOG, TestLogFixture, root_pop_leaf};
use super::kat_tests::hex64;
use super::lineage_tests::assert_refused;
use super::*;
use crate::keying::enums::ManagedPrincipalKind;
use crate::keying::{KeyingRefusal, KeyingResult, KeyingVerificationCode, canonical_text};
use crate::pqc::ml_dsa87_keygen;

/// A leaf of each kind, no two fields of which hold the same value.
fn leaves() -> [TransparencyLeaf; 8] {
    let text = str::to_owned;
    [
        TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
            user_id: text("user"),
            root_signing_key_fingerprint: hex64('1'),
            root_recovery_key_fingerprint: hex64('2'),
            identity_bundle_fingerprint: hex64('3'),
            statement_hash: hex64('4'),
        }),
        TransparencyLeaf::UserDeviceStateHead(UserDeviceStateHeadLeaf {
            user_id: text("user"),
            device_state_version: 5,
            prev_hash: Some(hex64('1')),
            state_hash: hex64('2'),
            key_epoch: 4,
            user_encryption_key_fingerprint: hex64('3'),
        }),
        TransparencyLeaf::PrincipalPolicyHead(PrincipalPolicyHeadLeaf {
            organization_id: text("organization"),
            principal_type: ManagedPrincipalKind::Group,
            principal_id: text("principal"),
            policy_version: 5,
            prev_hash: Some(hex64('1')),
            key_epoch: 4,
            state_hash: hex64('2'),
            key_fingerprint: hex64('3'),
        }),
        TransparencyLeaf::AccessManifestHead(AccessManifestHeadLeaf {
            object_kind: TransparencyManifestObjectKind::Container,
            object_id: text("object"),
            organization_id: text("organization"),
            epoch: 5,
            prev_hash: Some(hex64('1')),
            manifest_hash: hex64('2'),
        }),
        TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
            document_id: text("document"),
            organization_id: text("organization"),
            content_key_epoch: 5,
            prev_hash: Some(hex64('1')),
            bundle_hash: hex64('2'),
            link_set_manifest_hash: hex64('3'),
            content_key_commitment: hex64('4'),
        }),
        TransparencyLeaf::AttachmentBindingEvent(AttachmentBindingEventLeaf {
            organization_id: text("organization"),
            document_id: text("document"),
            slot_id_hash: hex64('1'),
            blob_id: text("blob"),
            binding_id: text("binding"),
            previous_binding_id: Some(text("previous")),
            event_type: TransparencyAttachmentEventType::Bind,
            prev_hash: Some(hex64('2')),
            event_hash: hex64('3'),
            document_manifest_hash: hex64('4'),
        }),
        TransparencyLeaf::PurgeProof(PurgeProofLeaf {
            object_kind: TransparencyManifestObjectKind::Document,
            object_id: text("object"),
            organization_id: text("organization"),
            prev_hash: hex64('1'),
            event_hash: hex64('2'),
            source_container_id: Some(text("container")),
        }),
        TransparencyLeaf::DocumentContentHead(DocumentContentHeadLeaf {
            document_id: text("document"),
            organization_id: text("organization"),
            sequence: 5,
            prev_hash: Some(hex64('1')),
            write_header_hash: hex64('2'),
            committed_version_vector_hash: hex64('3'),
        }),
    ]
}

/// The place of every field of `value`, and of those of what it holds.
fn fields(value: &Value, at: &str, found: &mut Vec<String>) {
    let inner: Vec<(String, &Value)> = match value {
        Value::Object(map) => map
            .iter()
            .map(|(key, inner)| (key.replace('/', "~1"), inner))
            .collect(),
        Value::Array(items) => (0..)
            .zip(items)
            .map(|(index, inner): (usize, _)| (index.to_string(), inner))
            .collect(),
        _ => return,
    };
    for (key, inner) in inner {
        let path = format!("{at}/{key}");
        fields(inner, &path, found);
        if value.is_object() {
            found.push(path);
        }
    }
}

/// Asserts that `refused` has the code that its message calls for.
fn assert_code_fits(refused: &KeyingRefusal) {
    let code = match refused.message.as_str() {
        message if message.contains(" lowercase hex hash") => KeyingVerificationCode::HashMismatch,
        message
            if message.ends_with(" is unsupported") || message.contains(".version must be ") =>
        {
            KeyingVerificationCode::InvalidDomain
        }
        message if message.contains(" must equal ") => KeyingVerificationCode::ObjectMismatch,
        _ => KeyingVerificationCode::InvalidShape,
    };
    assert_eq!(refused.verification_code(), Some(code), "{refused:?}");
}

/// Asserts that `parse` accepts `json`, refuses it with any one field of
/// another type by that field's name, and takes no field away from it but
/// those at `optional`, and none beside them.
fn assert_reads_each_field<T: std::fmt::Debug>(
    json: &str,
    optional: &[&str],
    parse: impl Fn(&str) -> KeyingResult<T>,
) {
    let whole: Value = serde_json::from_str(json).unwrap();
    let parse = |value: &Value| parse(&canonical_json(value));
    parse(&whole).unwrap();
    let mut places = Vec::new();
    fields(&whole, "", &mut places);
    for place in places {
        let (parent, key) = place.rsplit_once('/').unwrap();
        let held = whole.pointer(&place).unwrap();
        let other = if held.is_boolean() {
            json!("true")
        } else {
            json!(true)
        };
        let with = |change: &dyn Fn(&mut Map<String, Value>)| {
            let mut changed = whole.clone();
            change(
                changed
                    .pointer_mut(parent)
                    .unwrap()
                    .as_object_mut()
                    .unwrap(),
            );
            parse(&changed)
        };
        let key = key.replace("~1", "/");
        let refused = with(&|object| object[&key] = other.clone()).unwrap_err();
        let by_name = refused.message.contains(&format!(".{key} "));
        let as_no_object = refused.message.contains(" must be an object");
        let named = match held {
            Value::Object(_) => as_no_object,
            Value::Null => by_name || as_no_object,
            _ => by_name,
        };
        assert!(named, "{place}: {refused:?}");
        assert_code_fits(&refused);
        let missing = with(&|object| assert!(object.remove(&key).is_some()));
        assert_eq!(
            missing.is_ok(),
            optional.contains(&&*place),
            "{place}: {missing:?}"
        );
        let beside = with(&|object| assert_eq!(object.insert("extra".into(), json!(1)), None));
        assert!(beside.is_err(), "beside {place}");
    }
}

fn canonical_json(value: &Value) -> String {
    crate::canonical::parse_canonical_json(&value.to_string())
        .unwrap()
        .to_canonical_string()
}

#[test]
fn a_leaf_is_read_back_as_it_was_written() {
    for leaf in leaves() {
        let json = canonical_text(leaf.draft()).unwrap();
        assert_eq!(parse_transparency_leaf(&json), Ok(leaf.clone()));
        let frame = leaf.canonical_frame_bytes().unwrap();
        assert_eq!(parse_transparency_leaf_frame(&frame), Ok(leaf));
    }
}

#[test]
fn a_leaf_with_a_bad_field_is_refused_by_its_name() {
    for leaf in leaves() {
        let json = canonical_text(leaf.draft()).unwrap();
        assert_reads_each_field(&json, &[], parse_transparency_leaf);
        let frame = String::from_utf8(leaf.canonical_frame_bytes().unwrap()).unwrap();
        assert_reads_each_field(&frame, &[], |json| {
            parse_transparency_leaf_frame(json.as_bytes())
        });
    }
}

#[test]
fn an_identity_statement_with_a_bad_field_is_refused_by_its_name() {
    let (public, secret) = ml_dsa87_keygen(&[0x31; 32]).unwrap();
    let recovery = vec![0x32; 1568];
    let (domain, at) = ("https://tearleads.com", "2026-12-28T20:00:00.000Z");
    let unsigned =
        UnsignedRootIdentityPop::from_root_keys("user-1", domain, &public, &recovery, at).unwrap();
    let signed = sign_root_identity_pop(unsigned, &secret, &[], true).unwrap();
    assert_reads_each_field(&signed.to_canonical_json().unwrap(), &[], |json| {
        verify_root_identity_pop(json, &public, &recovery, domain, Some("user-1"))
    });
}

/// An envelope of one log, each list of which holds other hashes.
fn proof_envelope() -> TransparencyProofEnvelope {
    let mut log = TestLogFixture::greenfield_global(0x11, 0x21);
    let leaves = log.append_root_pops(&[("user-1", 1), ("user-2", 2), ("user-3", 3)]);
    let mut bundle = log.build_bundle((3, 2), (1, 1), 1_700_000_000, &[0], 3);
    bundle.witnessed_checkpoint = log.checkpoint_at(2, Some(hex64('a')), Some(1_700_000_000));
    bundle.inclusions[0].canonical_leaf_json = Some(canonical_text(leaves[0].draft()).unwrap());
    TransparencyProofEnvelope { logs: vec![bundle] }
}

/// A manifest with one shard, whose global log continues an older one.
fn trust_manifest() -> TransparencyTrustManifest {
    let global = TestLogFixture::greenfield_global(0x11, 0x21);
    let shard = TestLogFixture::greenfield(SHARD_LOG, 0x12, "w2.tearleads.com/v1", 0x22);
    let mut manifest = global.staging_manifest(&[("org-alpha", &shard.log)]);
    manifest.global_log.genesis_anchor = GenesisSnapshotAnchor {
        tree_size: 4,
        log_root: hex64('a'),
        source_checkpoint: Some(SourceCheckpointAnchor {
            log_id: "transparency.tearleads.com/v1/staging-old".to_owned(),
            tree_size: 4,
            log_root: hex64('a'),
            break_glass_dr: true,
        }),
    };
    manifest
}

#[test]
fn a_proof_or_checkpoint_with_a_bad_field_is_refused_by_its_name() {
    let envelope = proof_envelope();
    let checkpoint = &envelope.logs[0].witnessed_checkpoint;
    assert_reads_each_field(
        &checkpoint.to_canonical_json().unwrap(),
        &[],
        parse_signed_transparency_checkpoint,
    );
    let json = encode_transparency_proof_envelope_json(&envelope).unwrap();
    let preimage = "/logs/0/inclusions/0/canonicalLeafJson";
    assert_reads_each_field(&json, &[preimage], parse_transparency_proof_envelope);
    assert_eq!(parse_transparency_proof_envelope(&json), Ok(envelope));
}

#[test]
fn a_trust_manifest_with_a_bad_field_is_refused_by_its_name() {
    let manifest = trust_manifest();
    let json = serialize_transparency_trust_manifest(&manifest).unwrap();
    let shard = "/orgShards/org-alpha";
    assert_reads_each_field(&json, &[shard], parse_transparency_trust_manifest);
    assert_eq!(parse_transparency_trust_manifest(&json), Ok(manifest));
}

#[test]
fn a_field_beyond_its_bounds_is_refused_by_its_name() {
    let envelope = encode_transparency_proof_envelope_json(&proof_envelope()).unwrap();
    let manifest = serialize_transparency_trust_manifest(&trust_manifest()).unwrap();
    let refused = |json: &str, place: &str, value: Value| {
        let mut changed: Value = serde_json::from_str(json).unwrap();
        *changed.pointer_mut(place).unwrap() = value;
        let changed = canonical_json(&changed);
        let answer = if json == manifest {
            parse_transparency_trust_manifest(&changed).map(drop)
        } else {
            parse_transparency_proof_envelope(&changed).map(drop)
        };
        let refused = answer.unwrap_err();
        assert_code_fits(&refused);
        refused.message
    };
    let beyond_safe = MAX_TRANSPARENCY_SAFE_INT + 1;
    for (place, value, problem) in [
        (
            "/logs/0/clientConsistencyProof",
            json!([hex64('1'), "x"]),
            "transparency log proof bundle.clientConsistencyProof entries must be 64-character lowercase hex hashes",
        ),
        (
            "/logs/0/inclusions/0/auditPath",
            json!(vec![hex64('1'); 65]),
            "transparency inclusion proof entry.auditPath exceeds maximum length of 64",
        ),
        (
            "/logs/0/inclusions/0/canonicalLeafJson",
            json!("x".repeat(4_097)),
            "transparency inclusion canonicalLeafJson exceeds maximum length",
        ),
        (
            "/logs/0/inclusions/0/leafIndex",
            json!(beyond_safe),
            "transparency inclusion proof entry.leafIndex must be a non-negative safe integer",
        ),
    ] {
        assert_eq!(refused(&envelope, place, value), problem);
    }
    for (place, value, problem) in [
        (
            "/globalLog/requiredWitnesses",
            json!(65),
            "trusted transparency log.requiredWitnesses exceeds maximum bound of 64",
        ),
        (
            "/globalLog/witnesses",
            json!(vec![0; 65]),
            "trusted transparency log.witnesses exceeds maximum cap of 64",
        ),
        (
            "/globalLog/genesisAnchor/sourceCheckpoint/treeSize",
            json!(0),
            "transparency source checkpoint.treeSize must be a positive safe integer",
        ),
    ] {
        assert_eq!(refused(&manifest, place, value), problem);
    }
}

/// A checkpoint and a manifest refuse an unknown witness algorithm with
/// different codes.
#[test]
fn an_unknown_witness_algorithm_is_refused_as_what_names_it_says() {
    let change = |json: &str| json.replacen("\"algorithm\":\"", "\"algorithm\":\"other-", 1);
    let checkpoint = &proof_envelope().logs[0].witnessed_checkpoint;
    let checkpoint = change(&checkpoint.to_canonical_json().unwrap());
    assert_refused(
        parse_signed_transparency_checkpoint(&checkpoint),
        KeyingVerificationCode::InvalidDomain,
    );
    let manifest = serialize_transparency_trust_manifest(&trust_manifest()).unwrap();
    assert_refused(
        parse_transparency_trust_manifest(&change(&manifest)),
        KeyingVerificationCode::InvalidShape,
    );
}

#[test]
fn known_sizes_and_queued_checkpoints_with_a_bad_field_are_refused_by_its_name() {
    assert_reads_each_field(
        r#"{"transparency.tearleads.com/v1/staging":{"seenTreeSize":12,"witnessedTreeSize":10}}"#,
        &["/transparency.tearleads.com~1v1~1staging"],
        parse_known_checkpoints_json,
    );
    assert_reads_each_field(
        r#"[{"firstSeenUnixSeconds":5,"treeSize":3}]"#,
        &[],
        UnwitnessedCheckpointQueue::from_canonical_json,
    );
}

/// Breaks one field of a leaf, and says how its validator refuses that.
macro_rules! broken {
    ($($kind:ident.$field:ident = $value:expr => $problem:literal,)+) => {
        [$((
            (|mut leaf| {
                if let TransparencyLeaf::$kind(fields) = &mut leaf {
                    fields.$field = $value;
                    return Some(leaf);
                }
                None
            }) as fn(TransparencyLeaf) -> Option<TransparencyLeaf>,
            concat!(stringify!($kind), ".", stringify!($field)),
            $problem,
        ),)+]
    };
}

#[test]
fn a_leaf_is_not_written_with_a_bad_field() {
    let cases = broken! {
        RootIdentityPop.user_id = "a:b".into() => "root_identity_pop.userId must not contain ':'",
        RootIdentityPop.root_signing_key_fingerprint = "x".into() => "root_identity_pop.rootSigningKeyFingerprint must be a 64-character lowercase hex hash",
        RootIdentityPop.statement_hash = "x".into() => "root_identity_pop.statementHash must be a 64-character lowercase hex hash",
        UserDeviceStateHead.device_state_version = 0 => "user_device_state_head.deviceStateVersion must be a positive safe integer",
        UserDeviceStateHead.device_state_version = 1 => "user_device_state_head.prevHash must be null when user_device_state_head.deviceStateVersion is 1",
        UserDeviceStateHead.prev_hash = None => "user_device_state_head.prevHash must be present when user_device_state_head.deviceStateVersion is greater than 1",
        UserDeviceStateHead.prev_hash = Some("x".into()) => "user_device_state_head.prevHash must be a 64-character lowercase hex hash",
        UserDeviceStateHead.key_epoch = 6 => "user_device_state_head.keyEpoch cannot exceed version",
        UserDeviceStateHead.user_encryption_key_fingerprint = "x".into() => "user_device_state_head.userEncryptionKeyFingerprint must be a 64-character lowercase hex hash",
        PrincipalPolicyHead.principal_type = ManagedPrincipalKind::Organization => "principal_policy_head.organizationId must equal principalId for organization principals",
        PrincipalPolicyHead.policy_version = MAX_TRANSPARENCY_SAFE_INT + 1 => "principal_policy_head.policyVersion must be a positive safe integer",
        PrincipalPolicyHead.key_epoch = 0 => "principal_policy_head.keyEpoch must be a positive safe integer",
        PrincipalPolicyHead.key_fingerprint = "x".into() => "principal_policy_head.keyFingerprint must be a 64-character lowercase hex hash",
        AccessManifestHead.object_id = String::new() => "access_manifest_head.objectId must be a non-empty string",
        AccessManifestHead.epoch = 1 => "access_manifest_head.prevHash must be null when access_manifest_head.epoch is 1",
        AccessManifestHead.manifest_hash = "x".into() => "access_manifest_head.manifestHash must be a 64-character lowercase hex hash",
        DocumentContentKeyBundle.document_id = "a:b".into() => "document_content_key_bundle.documentId must not contain ':'",
        DocumentContentKeyBundle.content_key_epoch = 0 => "document_content_key_bundle.contentKeyEpoch must be a positive safe integer",
        DocumentContentKeyBundle.link_set_manifest_hash = "x".into() => "document_content_key_bundle.linkSetManifestHash must be a 64-character lowercase hex hash",
        AttachmentBindingEvent.slot_id_hash = "x".into() => "attachment_binding_event.slotIdHash must be a 64-character lowercase hex hash",
        AttachmentBindingEvent.blob_id = String::new() => "attachment_binding_event.blobId must be a non-empty string",
        AttachmentBindingEvent.previous_binding_id = Some("binding".into()) => "attachment_binding_event.previousBindingId must differ from bindingId",
        AttachmentBindingEvent.event_type = TransparencyAttachmentEventType::Detach => "attachment_binding_event.previousBindingId must be null for attachment.detach",
        AttachmentBindingEvent.prev_hash = None => "attachment_binding_event.previousBindingId must be null on initial bind",
        AttachmentBindingEvent.document_manifest_hash = "x".into() => "attachment_binding_event.documentManifestHash must be a 64-character lowercase hex hash",
        PurgeProof.object_kind = TransparencyManifestObjectKind::Container => "purge_proof.sourceContainerId must be null when objectKind is container",
        PurgeProof.source_container_id = Some("a:b".into()) => "purge_proof.sourceContainerId must not contain ':'",
        PurgeProof.prev_hash = "x".into() => "purge_proof.prevHash must be a 64-character lowercase hex hash",
        DocumentContentHead.sequence = 0 => "document_content_head.sequence must be a positive safe integer",
        DocumentContentHead.prev_hash = Some("x".into()) => "document_content_head.prevHash must be a 64-character lowercase hex hash",
        DocumentContentHead.committed_version_vector_hash = "x".into() => "document_content_head.committedVersionVectorHash must be a 64-character lowercase hex hash",
    };
    for (change, field, problem) in cases {
        let leaf = leaves().into_iter().find_map(change).unwrap();
        let refused = leaf.canonical_frame_bytes().unwrap_err();
        assert_eq!(refused.message, problem, "{field}");
        assert_code_fits(&refused);
    }
}

#[test]
fn a_root_identity_statement_follows_no_other_leaf() {
    let json = canonical_text(root_pop_leaf("user-1", 1).draft()).unwrap();
    let hash = format!(r#""prevHash":"{}""#, hex64('1'));
    let following = json.replace(r#""prevHash":null"#, &hash);
    assert_ne!(following, json);
    assert_refused(
        parse_transparency_leaf(&following),
        KeyingVerificationCode::InvalidShape,
    );
}
