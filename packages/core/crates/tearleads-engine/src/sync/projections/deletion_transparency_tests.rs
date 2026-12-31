//! Transparency manifest enforcement tests for folder deletion proof verification.

use std::cell::Cell;

use tearleads_client::ports::{HttpPort, HttpRequest};
use tearleads_core::canonical::StringMap;

use super::{
    ALICE_, CAROL_, DynamicMockHttp, FolderDeletionProvePorts, FolderDeletions,
    HeldProjectionCitations, ProvenDeletions, PureRustBulkCrypto, SUB, SplitMixRng, SyncError,
    UsedHeldCitations, World, authed_mock_client, deleted_by, make_ctx, signer_keys_for,
};
use crate::sync::transparency_gate::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, transparency_gate_tests::setup_log,
};
use crate::test_support::FixedClock;

#[test]
fn deletion_proof_enforces_client_transparency_manifest_for_unknown_signer() {
    let mut world = World::new();
    world.read_folder(SUB).unwrap();
    let proof = deleted_by(&world, &CAROL_, &world.folder(SUB));
    assert!(!world.trusts(&CAROL_));

    let (_, _, manifest, _) = setup_log(0x55);
    let (keys, targets) = (ALICE_.actor.caller_keys(), StringMap::new());
    let (groups, signers) = (StringMap::new(), signer_keys_for(&[&ALICE_.actor]));
    let ctx = make_ctx(&ALICE_.actor, &keys, &targets, &groups, &signers);
    let people = &mut world.people;
    let saw_known_header = Cell::new(false);
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        if request.url.contains("/auth/user-identity/")
            && request.headers.iter().any(|h| {
                h.name
                    .eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
            })
        {
            saw_known_header.set(true);
        }
        people.send(request).unwrap()
    });
    let clock = FixedClock(1_775_200_000_000);
    let mut client = authed_mock_client(&mut http, &clock);
    client.set_transparency_manifest(Some(manifest));

    let mut proven = ProvenDeletions::default();
    let id = proof["containerId"].as_str().unwrap().to_owned();
    let mut rng = SplitMixRng(0xDE3);
    let mut held = HeldProjectionCitations::default();
    let mut del_ports = FolderDeletionProvePorts {
        storage: &mut world.db,
        client: &mut client,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held: &mut held,
    };
    let err = FolderDeletions::new(vec![(id.clone(), proof)], UsedHeldCitations::default())
        .prove(&mut del_ports, &ctx, None, &mut proven)
        .expect_err("unknown deletion signer without transparencyProof must be refused");
    assert!(
        matches!(err, SyncError::TransparencyProofRefused(_)),
        "expected TransparencyProofRefused, got {err:?}"
    );
    assert!(!proven.has(&id));
    assert!(!world.trusts(&CAROL_));
    assert!(
        saw_known_header.get(),
        "expected X-Tearleads-Known-Checkpoints header on identity fetch"
    );
}
