//! Transparency-refusal isolation tests for batched writer-projection extras.
//!
//! When an extra folder in a batch cites an unpinned signer whose
//! `GET /auth/user-identity/:userId` response lacks a valid `transparencyProof`,
//! `drop_extras` drops the extra and retries the primary alone instead of
//! poisoning the primary folder.

use super::{FOLDER, Fault, Here, OTHER, Server, SyncError};
use crate::sync::trust::transparency_gate::transparency_gate_tests::setup_log;

#[test]
fn an_extra_folder_whose_signer_fails_transparency_is_left_out() {
    let here = &mut Here::new();
    let server = Server::new(here, Fault::Devices);
    let (_, _, manifest, _) = setup_log(0x9A);
    here.lane.set_transparency_manifest(Some(manifest));

    // `FOLDER` is signed by Alice (already pinned), while `OTHER` is rekeyed by
    // unpinned Dana whose mock identity response omits `transparencyProof`.
    // The batch drops `OTHER` and verifies `FOLDER` alone on the retry.
    let (read, queries) = server.read(here, [FOLDER, OTHER], Fault::Nothing);
    assert!(
        read.is_ok(),
        "primary folder must survive extra refusal: {read:?}"
    );
    assert_eq!(queries, 2);
    assert!(!here.keeps_folder(OTHER));

    // When `OTHER` itself is the primary target, it fails closed with
    // `TransparencyProofRefused`.
    let (read, _) = server.read(here, [OTHER, FOLDER], Fault::Nothing);
    assert!(
        matches!(read, Err(SyncError::TransparencyProofRefused(_))),
        "expected TransparencyProofRefused when bad folder is primary, got {read:?}"
    );
    assert!(!here.keeps_folder(OTHER));
}
