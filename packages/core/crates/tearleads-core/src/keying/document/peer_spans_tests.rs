use super::peer_spans::{
    CommittedDocumentPeer, DocumentPeerCounter, DocumentPeerFrontier, DocumentPeerOwner,
    DocumentPeerVerdict, DocumentPeerVerdictOutcome, DocumentUpdatePeers,
    ROOT_PEER_OWNER_DEVICE_ID, USER_RECOVERY_PEER_OWNER_DEVICE_ID, canonical_peer_owner_device_id,
    judge_document_peer_spans,
};
use crate::canonical::{compare_canonical_strings, sort_stable_by};
use crate::keying::limits::MAX_DOCUMENT_PEER_FRONTIERS;

const WRITER_USER: &str = "writer-user";
const OTHER_USER: &str = "other-user";
const DEVICE_A_ID: &str = "11111111-2222-4333-8444-555555555555";
const DEVICE_B_ID: &str = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const STATE_HASH_1: &str = "1111111111111111111111111111111111111111111111111111111111111111";
const STATE_HASH_2: &str = "2222222222222222222222222222222222222222222222222222222222222222";
const FP_ROOT: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const FP_DEVICE_A: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const FP_DEVICE_B: &str = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
const FP_OTHER: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

fn device_name(device_id: &str, state_hash: &str) -> String {
    format!("device:{device_id}:{state_hash}")
}

fn owner(user_id: &str, device_id: &str, key_fingerprint: &str) -> DocumentPeerOwner {
    DocumentPeerOwner {
        user_id: user_id.to_owned(),
        device_id: device_id.to_owned(),
        key_fingerprint: key_fingerprint.to_owned(),
    }
}

fn counter(peer_id: &str, end_counter: u64) -> DocumentPeerCounter {
    DocumentPeerCounter {
        peer_id: peer_id.to_owned(),
        end_counter,
    }
}

fn assert_single_peer_owned(
    verdict: &DocumentPeerVerdict,
    peer_id: &str,
    committed_end_counter: u64,
) {
    assert_eq!(
        verdict.outcome,
        DocumentPeerVerdictOutcome::PeerOwned {
            peer_frontiers: vec![DocumentPeerFrontier {
                peer_id: peer_id.to_owned(),
                committed_end_counter,
            }],
        }
    );
}

#[test]
fn canonicalizes_device_and_root_signer_names() {
    assert_eq!(
        canonical_peer_owner_device_id(&device_name(DEVICE_A_ID, STATE_HASH_1)),
        DEVICE_A_ID
    );
    assert_eq!(
        canonical_peer_owner_device_id(&device_name(DEVICE_A_ID, STATE_HASH_2)),
        DEVICE_A_ID
    );
    assert_eq!(
        canonical_peer_owner_device_id("root"),
        ROOT_PEER_OWNER_DEVICE_ID
    );
    assert_eq!(
        canonical_peer_owner_device_id("signing-key:abcd"),
        ROOT_PEER_OWNER_DEVICE_ID
    );
    assert_eq!(
        canonical_peer_owner_device_id("device:not-a-uuid:short"),
        ROOT_PEER_OWNER_DEVICE_ID
    );
}

#[test]
fn walk_raises_frontier_so_only_spans_past_it_require_ownership() {
    let verdict = judge_document_peer_spans(
        &[
            CommittedDocumentPeer {
                peer_id: "1".to_owned(),
                committed_end_counter: 5,
                owner: Some(owner(OTHER_USER, ROOT_PEER_OWNER_DEVICE_ID, FP_OTHER)),
            },
            CommittedDocumentPeer {
                peer_id: "2".to_owned(),
                committed_end_counter: 4,
                owner: None,
            },
        ],
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![
                counter("1", 5),
                counter("2", 4),
                counter("3", 2),
                counter("3", 6),
            ],
        }],
        WRITER_USER,
        "root",
        FP_ROOT,
        false,
    )
    .unwrap();

    assert_eq!(
        verdict,
        DocumentPeerVerdict {
            writer_owner: owner(WRITER_USER, ROOT_PEER_OWNER_DEVICE_ID, FP_ROOT),
            outcome: DocumentPeerVerdictOutcome::Accepted {
                claimed_peer_ids: vec!["3".to_owned()],
            },
        }
    );
}

#[test]
fn same_user_sibling_device_and_root_vs_device_are_refused() {
    let committed = vec![CommittedDocumentPeer {
        peer_id: "1".to_owned(),
        committed_end_counter: 3,
        owner: Some(owner(WRITER_USER, DEVICE_A_ID, FP_DEVICE_A)),
    }];
    let extending = vec![DocumentUpdatePeers {
        dependencies: vec![],
        spans: vec![counter("1", 4)],
    }];

    // Same user, same device, rotated device-chain state hash -> accepted.
    let rotated = judge_document_peer_spans(
        &committed,
        &extending,
        WRITER_USER,
        &device_name(DEVICE_A_ID, STATE_HASH_2),
        FP_DEVICE_A,
        false,
    )
    .unwrap();
    assert_eq!(
        rotated.outcome,
        DocumentPeerVerdictOutcome::Accepted {
            claimed_peer_ids: vec![],
        }
    );
    assert_eq!(
        rotated.writer_owner,
        owner(WRITER_USER, DEVICE_A_ID, FP_DEVICE_A)
    );

    // Same user sibling device, root key, and rotated key on same device -> refused.
    for (writer_dev, writer_fp) in [
        (device_name(DEVICE_B_ID, STATE_HASH_1), FP_DEVICE_B),
        ("root".to_owned(), FP_ROOT),
        (device_name(DEVICE_A_ID, STATE_HASH_1), FP_DEVICE_B),
    ] {
        let refused = judge_document_peer_spans(
            &committed,
            &extending,
            WRITER_USER,
            &writer_dev,
            writer_fp,
            false,
        )
        .unwrap();
        assert_single_peer_owned(&refused, "1", 3);
    }
}

#[test]
fn fail_closed_migrated_owner_row_never_matches_root_or_device() {
    let committed = vec![CommittedDocumentPeer {
        peer_id: "7".to_owned(),
        committed_end_counter: 2,
        owner: Some(owner(WRITER_USER, "", "")),
    }];
    let extending = vec![DocumentUpdatePeers {
        dependencies: vec![],
        spans: vec![counter("7", 3)],
    }];

    let root_attempt =
        judge_document_peer_spans(&committed, &extending, WRITER_USER, "root", FP_ROOT, false)
            .unwrap();
    assert_single_peer_owned(&root_attempt, "7", 2);

    // Even with `claim_as_user_recovery = true`, fail-closed migrated rows refuse.
    let recovery_attempt =
        judge_document_peer_spans(&committed, &extending, WRITER_USER, "root", FP_ROOT, true)
            .unwrap();
    assert_single_peer_owned(&recovery_attempt, "7", 2);
}

#[test]
fn user_recovery_claims_share_across_owner_devices_but_never_override_live_device_peers() {
    let initial = judge_document_peer_spans(
        &[],
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![counter("50", 4)],
        }],
        WRITER_USER,
        &device_name(DEVICE_A_ID, STATE_HASH_1),
        FP_DEVICE_A,
        true,
    )
    .unwrap();
    let recovery_owner = owner(
        WRITER_USER,
        USER_RECOVERY_PEER_OWNER_DEVICE_ID,
        USER_RECOVERY_PEER_OWNER_DEVICE_ID,
    );
    assert_eq!(
        initial,
        DocumentPeerVerdict {
            writer_owner: recovery_owner.clone(),
            outcome: DocumentPeerVerdictOutcome::Accepted {
                claimed_peer_ids: vec!["50".to_owned()],
            },
        }
    );

    let committed = vec![
        CommittedDocumentPeer {
            peer_id: "50".to_owned(),
            committed_end_counter: 4,
            owner: Some(recovery_owner),
        },
        CommittedDocumentPeer {
            peer_id: "60".to_owned(),
            committed_end_counter: 2,
            owner: Some(owner(WRITER_USER, DEVICE_A_ID, FP_DEVICE_A)),
        },
    ];

    // Sibling Device B of the same user may extend the user-recovery peer.
    let sibling_recovery = judge_document_peer_spans(
        &committed,
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![counter("50", 9)],
        }],
        WRITER_USER,
        &device_name(DEVICE_B_ID, STATE_HASH_1),
        FP_DEVICE_B,
        true,
    )
    .unwrap();
    assert_eq!(
        sibling_recovery.outcome,
        DocumentPeerVerdictOutcome::Accepted {
            claimed_peer_ids: vec![],
        }
    );

    // Another user is still refused on a user-recovery peer.
    let other_user_refused = judge_document_peer_spans(
        &committed,
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![counter("50", 9)],
        }],
        OTHER_USER,
        "root",
        FP_OTHER,
        true,
    )
    .unwrap();
    assert_single_peer_owned(&other_user_refused, "50", 4);

    // Passing `claim_as_user_recovery = true` NEVER overrides an existing live device-owned peer.
    let live_peer_refused = judge_document_peer_spans(
        &committed,
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans: vec![counter("60", 5)],
        }],
        WRITER_USER,
        &device_name(DEVICE_B_ID, STATE_HASH_1),
        FP_DEVICE_B,
        true,
    )
    .unwrap();
    assert_single_peer_owned(&live_peer_refused, "60", 2);
}

#[test]
fn refused_peers_are_deduped_canonical_and_capped() {
    let peer_ids: Vec<String> = (0..MAX_DOCUMENT_PEER_FRONTIERS + 2)
        .map(|i| format!("{}", i + 10))
        .collect();
    let committed: Vec<CommittedDocumentPeer> = peer_ids
        .iter()
        .map(|peer_id| CommittedDocumentPeer {
            peer_id: peer_id.clone(),
            committed_end_counter: 1,
            owner: Some(owner(OTHER_USER, ROOT_PEER_OWNER_DEVICE_ID, FP_OTHER)),
        })
        .collect();
    let spans: Vec<DocumentPeerCounter> = peer_ids
        .iter()
        .flat_map(|peer_id| [counter(peer_id, 2), counter(peer_id, 3)])
        .collect();

    let verdict = judge_document_peer_spans(
        &committed,
        &[DocumentUpdatePeers {
            dependencies: vec![],
            spans,
        }],
        WRITER_USER,
        "root",
        FP_ROOT,
        false,
    )
    .unwrap();

    let mut expected_ids = peer_ids;
    sort_stable_by(&mut expected_ids, |l, r| compare_canonical_strings(l, r));
    expected_ids.truncate(MAX_DOCUMENT_PEER_FRONTIERS);
    let expected: Vec<DocumentPeerFrontier> = expected_ids
        .into_iter()
        .map(|peer_id| DocumentPeerFrontier {
            peer_id,
            committed_end_counter: 1,
        })
        .collect();
    assert_eq!(
        verdict.outcome,
        DocumentPeerVerdictOutcome::PeerOwned {
            peer_frontiers: expected,
        }
    );
}

#[test]
fn dependencies_enforce_request_order_and_peer_owned_outranks_uncommitted() {
    let first = DocumentUpdatePeers {
        dependencies: vec![],
        spans: vec![counter("9", 3)],
    };
    let second = DocumentUpdatePeers {
        dependencies: vec![counter("9", 3)],
        spans: vec![counter("9", 5)],
    };

    let in_order = judge_document_peer_spans(
        &[],
        &[first.clone(), second.clone()],
        WRITER_USER,
        "root",
        FP_ROOT,
        false,
    )
    .unwrap();
    assert_eq!(
        in_order.outcome,
        DocumentPeerVerdictOutcome::Accepted {
            claimed_peer_ids: vec!["9".to_owned()],
        }
    );

    let reversed =
        judge_document_peer_spans(&[], &[second, first], WRITER_USER, "root", FP_ROOT, false)
            .unwrap();
    assert_eq!(
        reversed.outcome,
        DocumentPeerVerdictOutcome::DependencyUncommitted {
            peer_frontiers: vec![DocumentPeerFrontier {
                peer_id: "9".to_owned(),
                committed_end_counter: 0,
            }],
        }
    );

    let both = judge_document_peer_spans(
        &[CommittedDocumentPeer {
            peer_id: "1".to_owned(),
            committed_end_counter: 2,
            owner: Some(owner(OTHER_USER, ROOT_PEER_OWNER_DEVICE_ID, FP_OTHER)),
        }],
        &[DocumentUpdatePeers {
            dependencies: vec![counter("5", 9)],
            spans: vec![counter("1", 3)],
        }],
        WRITER_USER,
        "root",
        FP_ROOT,
        false,
    )
    .unwrap();
    assert_eq!(
        both.outcome,
        DocumentPeerVerdictOutcome::PeerOwned {
            peer_frontiers: vec![DocumentPeerFrontier {
                peer_id: "1".to_owned(),
                committed_end_counter: 2,
            }],
        }
    );
}

#[test]
fn rejects_empty_writer_identity_and_duplicate_committed_peers() {
    assert!(judge_document_peer_spans(&[], &[], "", "root", FP_ROOT, false).is_err());
    assert!(judge_document_peer_spans(&[], &[], WRITER_USER, "root", "", false).is_err());
    let dup = vec![
        CommittedDocumentPeer {
            peer_id: "1".to_owned(),
            committed_end_counter: 1,
            owner: None,
        },
        CommittedDocumentPeer {
            peer_id: "1".to_owned(),
            committed_end_counter: 2,
            owner: None,
        },
    ];
    assert!(judge_document_peer_spans(&dup, &[], WRITER_USER, "root", FP_ROOT, false).is_err());
}
