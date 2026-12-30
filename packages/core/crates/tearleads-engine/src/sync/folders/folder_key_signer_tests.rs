//! Two checks come before an edit is sent: somebody who may write made the
//! document's key, and the keys of its folders are current. Neither stands in for
//! the other. The signer is judged first, when the served document is accepted.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_stale_projection_helpers::NOW;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor};
use crate::test_support::{TestRng, seed_founder};

use super::fixture::{Removed, SUB};
use super::public_path_tests::served_to_carol;
use crate::sync::SyncError;
use crate::sync::keys::content_key_signer_device::{Device, opens};
use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, ORG, content_key_bundle, document_projection, link_document,
};
use crate::sync::keys::content_key_signer_folder::FIRST_KEY;

/// Carol edits a document that is in a folder of hers and in `SUB`, which she cannot
/// open. Mallory never had access to either.
#[test]
fn the_signer_and_the_folder_keys_are_checked_apart() {
    for (may_sign, current) in [(true, true), (true, false), (false, true), (false, false)] {
        let label = format!("may sign {may_sign}, current {current}");
        let case = Removed::new();
        let (alice, bob, carol) = (&case.world.alice, &case.world.bob, &case.world.carol);
        let mallory = UserActor::new(&mut TestRng(99), ORG, "mallory", "dev-m");
        let rng = &mut SplitMixRng(0xCA03);
        let home = &case.world.other.writer_projection;
        let (home, _) = share_container_at(rng, home, alice, carol, "write", NOW);

        let first = link_document(rng, &case.made_in, alice, &FIRST_KEY, None);
        let document = link_document(rng, &home, alice, &FIRST_KEY, Some(&first));
        let folders = [&home, &case.made_in];
        let spec = BundleSpec {
            signer: if may_sign { alice } else { &mallory },
            epoch: 1,
            key: &FIRST_KEY,
            opening: &folders,
            targets: &folders,
        };
        let bundle = content_key_bundle(rng, &document, &spec);
        let sub = if current { &case.made_in } else { &case.stale };
        let served = document_projection(&document, &[&home, sub], &folders, &bundle);
        let served = served_to_carol(&served, &home, sub, &case.made_in);

        let mut device = Device::new(carol, &[alice, bob, carol, &mallory]);
        seed_founder(&mut device.storage, ORG, "alice");
        let pass = device.sync(&served, &[]);
        let sent = may_sign && current;
        assert_eq!(
            opens(&pass, 1, &FIRST_KEY),
            sent,
            "{label}: {:?}",
            pass.result
        );
        assert_eq!(device.queued(), usize::from(!sent), "{label}");
        let incidents = device.incident_codes();
        match &pass.result {
            Ok(()) => assert!(sent, "{label}"),
            Err(SyncError::ContainerKekRepairInaccessible { container_id }) => {
                assert!(may_sign && !current, "{label}");
                assert_eq!(container_id, SUB);
            }
            Err(other) => assert!(!may_sign, "{label}: {other:?}"),
        }
        let recorded: &[&str] = if may_sign { &[] } else { &["unauthorized"] };
        assert_eq!(incidents, recorded, "{label}: {:?}", pass.result);
    }
}
