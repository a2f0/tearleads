#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::StringMap;

use tearleads_client::backup::anchors_terminal::validate_security_incident_identity;
use tearleads_client::backup::table::{BackupRow, BackupSqlValue};
use tearleads_client::repos::containers::TombstoneReason;
use tearleads_client::repos::history::SettledTailOrigin;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::repos::incidents::{
    derive_security_incident_id, serialize_canonical_evidence_hashes,
};
use tearleads_client::repos::intents::{LocalIntentLane, LocalIntentSyncStatus};
use tearleads_client::repos::watermarks::ContainerSyncLane;

#[test]
fn fuzz_security_incident_id_always_validates_against_backup_anchor_checker() {
    bolero::check!()
        .with_type::<(
            Option<String>,
            String,
            String,
            String,
            Option<String>,
            Option<String>,
            Vec<(String, String)>,
        )>()
        .for_each(|(domain, code, op, kind, obj_id, org_id, raw_ev)| {
            let mut ev_map = StringMap::new();
            for (k, v) in raw_ev.iter().take(8) {
                if !k.is_empty() {
                    ev_map.insert(k.clone(), v.clone());
                }
            }
            let Ok(ev_json) = serialize_canonical_evidence_hashes(&ev_map) else {
                return;
            };
            let id = derive_security_incident_id(
                domain.as_deref(),
                code,
                op,
                kind,
                obj_id.as_deref(),
                org_id.as_deref(),
                &ev_json,
            );
            assert!(id.starts_with("incident_v1_"));
            assert_eq!(id.len(), "incident_v1_".len() + 64);

            let opt_val = |v: &Option<String>| {
                v.as_ref()
                    .map_or(BackupSqlValue::Null, |s| BackupSqlValue::String(s.clone()))
            };
            let mut row = BackupRow::default();
            row.set("id", BackupSqlValue::String(id));
            row.set("trust_domain", opt_val(domain));
            row.set("code", BackupSqlValue::String(code.clone()));
            row.set("operation", BackupSqlValue::String(op.clone()));
            row.set("object_kind", BackupSqlValue::String(kind.clone()));
            row.set("object_id", opt_val(obj_id));
            row.set("organization_id", opt_val(org_id));
            row.set("evidence_hashes", BackupSqlValue::String(ev_json));
            validate_security_incident_identity(&row).unwrap();
        });
}

#[test]
fn fuzz_repository_enum_parsers_and_lane_keys_round_trip() {
    for prov in [
        IdentityPinProvenance::Observed,
        IdentityPinProvenance::Link,
        IdentityPinProvenance::SelfPin,
    ] {
        assert_eq!(IdentityPinProvenance::parse(prov.as_str()), Some(prov));
    }
    assert!(IdentityPinProvenance::Observed < IdentityPinProvenance::Link);
    assert!(IdentityPinProvenance::Link < IdentityPinProvenance::SelfPin);

    for reason in [TombstoneReason::Deleted, TombstoneReason::AccessRevoked] {
        assert_eq!(TombstoneReason::parse(reason.as_str()), Some(reason));
    }
    for lane in [
        LocalIntentLane::ContainerCreate,
        LocalIntentLane::ContainerMove,
        LocalIntentLane::DocumentPlacement,
    ] {
        assert_eq!(LocalIntentLane::parse(lane.as_str()), Some(lane));
    }
    for status in [
        LocalIntentSyncStatus::Pending,
        LocalIntentSyncStatus::Synced,
        LocalIntentSyncStatus::Blocked,
        LocalIntentSyncStatus::Denied,
        LocalIntentSyncStatus::Unavailable,
    ] {
        assert_eq!(LocalIntentSyncStatus::parse(status.as_str()), Some(status));
    }
    for origin in [SettledTailOrigin::Local, SettledTailOrigin::Remote] {
        assert_eq!(SettledTailOrigin::parse(origin.as_str()), Some(origin));
    }

    bolero::check!().with_type::<String>().for_each(|raw| {
        if let Some(p) = IdentityPinProvenance::parse(raw) {
            assert_eq!(p.as_str(), raw);
        }
        if let Some(r) = TombstoneReason::parse(raw) {
            assert_eq!(r.as_str(), raw);
        }
        if let Some(l) = LocalIntentLane::parse(raw) {
            assert_eq!(l.as_str(), raw);
        }
        if let Some(s) = LocalIntentSyncStatus::parse(raw) {
            assert_eq!(s.as_str(), raw);
        }
        if let Some(o) = SettledTailOrigin::parse(raw) {
            assert_eq!(o.as_str(), raw);
        }
        assert_eq!(
            ContainerSyncLane::Parent(Some(raw.clone())).to_key_parts(),
            ("container_parent", format!("parent:{raw}"))
        );
    });
}

#[test]
fn fuzz_verified_attribution_reducer_preserves_authored_relayed_invariants() {
    use tearleads_client::repos::document_attribution::{
        AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
        TransparencyProofCoords, VerifiedPeerAuthor, reduce_verified_attribution_spans,
    };

    bolero::check!()
        .with_type::<Vec<(u8, u8, u8, u8, u8)>>()
        .for_each(|ops| {
            let incoming: Vec<IncomingAttributionUpdate> = ops
                .iter()
                .take(12)
                .enumerate()
                .map(|(idx, &(peer_b, s_b, len_b, writer_b, auth_b))| {
                    let start = i32::from(s_b % 32);
                    let end = start + i32::from(len_b % 16) + 1;
                    let writer = format!("user-{}", writer_b % 4);
                    let peer_author = match auth_b % 3 {
                        0 => Some(VerifiedPeerAuthor {
                            author_user_id: writer.clone(),
                            author_device_id: format!("dev-{writer}"),
                            author_key_fingerprint: format!("fp-{writer}"),
                            authority_kind: AttributionAuthorityKind::Authored,
                        }),
                        1 => Some(VerifiedPeerAuthor {
                            author_user_id: format!("author-{}", writer_b.wrapping_add(1) % 4),
                            author_device_id: "dev-author".to_owned(),
                            author_key_fingerprint: "fp-author".to_owned(),
                            authority_kind: AttributionAuthorityKind::Relayed,
                        }),
                        _ => None,
                    };
                    IncomingAttributionUpdate {
                        update_id: format!("u-{idx}"),
                        writer_user_id: writer.clone(),
                        writer_device_id: format!("dev-{writer}"),
                        writer_key_fingerprint: format!("fp-{writer}"),
                        authority_kind: AttributionAuthorityKind::Direct,
                        signed_at: "2026-04-12T00:00:00Z".to_owned(),
                        server_created_at: "2026-04-12T00:00:01Z".to_owned(),
                        transparency: TransparencyProofCoords::default(),
                        spans: vec![IncomingAttributionSpan {
                            peer_id: (peer_b % 3 + 1).to_string(),
                            start_counter: start,
                            end_counter: end,
                            peer_author,
                        }],
                    }
                })
                .collect();

            let plan = reduce_verified_attribution_spans(&[], &incoming);
            let mut sorted = plan.insert_rows;
            sorted.sort_by(|a, b| {
                a.peer_id
                    .cmp(&b.peer_id)
                    .then_with(|| a.start_counter.cmp(&b.start_counter))
            });
            for pair in sorted.windows(2) {
                if let [a, b] = pair
                    && a.peer_id == b.peer_id
                {
                    assert!(
                        a.end_counter <= b.start_counter,
                        "reduced spans for peer {} must be disjoint and sorted: {a:?} vs {b:?}",
                        a.peer_id
                    );
                }
            }
            for span in &sorted {
                assert!(span.start_counter < span.end_counter);
                if span.authority_kind == AttributionAuthorityKind::Relayed {
                    assert_ne!(span.author_user_id, "");
                }
            }
        });
}
