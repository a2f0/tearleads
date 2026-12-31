//! A new device: the page has loaded a folder, and no sync pass has run yet. The
//! page gets what the server sent, unverified, and passes it on to be shared.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::mutations::{
    ContainerShareRecipient, UserEncryptionTarget, rebase_container_writer_projection,
    share_container,
};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in};
use crate::test_support::TestRng;

use super::fixture::{Removed, device_from_before};
use super::server_fixture::{Lane, Server};
use crate::sync::SyncError;
use crate::sync::keys::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::keys::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use crate::sync::proj::projections_wire::DecodedContainerProjectionItem;
use crate::sync::projections::query_container_writer_projections;

const DEEP: &str = "ctr-deep";

/// The folder `id` as the page gets it.
fn loaded_by_the_page(l: &mut Lane<'_, '_>, id: &str) -> Value {
    let ids = [id.to_owned()];
    let batch = query_container_writer_projections(l.db, l.client, &ids, l.held).unwrap();
    match batch.results.into_iter().next() {
        Some(DecodedContainerProjectionItem::Projection { projection, .. }) => projection,
        other => panic!("{other:?}"),
    }
}

/// Shares the folder `id`, which the page holds as `held`, with `user`.
pub(super) fn share_with(
    l: &mut Lane<'_, '_>,
    id: &str,
    held: Value,
    user: &UserEncryptionTarget,
) -> Result<(), SyncError> {
    share_at(l, id, held, user, "read")
}

/// [`share_with`] at `access_level`.
pub(super) fn share_at(
    l: &mut Lane<'_, '_>,
    id: &str,
    held: Value,
    user: &UserEncryptionTarget,
    access_level: &str,
) -> Result<(), SyncError> {
    let author = l.exec.author_for_organization("org-1");
    let (ctx, keks) = l.exec.split_mutation_context_with_author_mut(&author, NOW);
    let recipient = ContainerShareRecipient::User {
        target: user,
        access_level,
    };
    let aes = &PureRustBulkCrypto;
    share_container(
        &mut crate::sync::mutations::SyncLanePorts::new(l.db, l.client, aes, l.rng, l.held),
        id,
        held,
        &recipient,
        None,
        &ctx,
        keks,
    )
    .map(drop)
}

fn public_key_of(folder: &Value) -> Value {
    let path = folder["path"].as_array().unwrap();
    path.last().unwrap()["state"]["containerKeyPublicKey"].clone()
}

/// `DEEP` is in `SUB`, which is in `ROOT`. If Bob was removed from `ROOT`, both keys
/// below it are renewed before Carol gets one, as he could open the old ones.
#[test]
fn the_first_share_renews_the_folders_above_before_it() {
    for outdated in [false, true] {
        let mut case = Removed::new();
        let deep = folder_in(&mut TestRng(94), &case.made_in, DEEP, &case.world.alice);
        let (above, deep) = if outdated {
            let deep = rebase_container_writer_projection(&deep, &case.stale).unwrap();
            (case.stale.clone(), deep)
        } else {
            (case.made_in.clone(), deep)
        };
        case.world.db = device_from_before();

        let server = Server::of(&[&above, &deep], None);
        let carol = case.world.carol.target.clone();
        let sent = case.run(case.lane(), &server, |l| {
            let loaded = loaded_by_the_page(l, DEEP);
            share_with(l, DEEP, loaded, &carol)
        });

        let query = "/containers/writer-projections/query";
        let mut steps = vec![query];
        if outdated {
            steps.extend([query, "/containers/ctr-sub/rekey"]);
            steps.extend([query, "/containers/ctr-deep/rekey", query]);
        }
        steps.push("/containers/ctr-deep/share");
        assert_eq!(sent.steps(), steps, "{:?}", sent.result);

        let wraps = sent.bodies("/share")[0]["wraps"].as_array().unwrap();
        let wrap = wraps.iter().find(|w| w["recipientId"] == "carol").unwrap();
        let field = |name: &str| wrap[name].as_str().unwrap();
        let opened = unwrap_container_kek_from_wrap(
            &case.world.carol.kem_sk,
            field("recipientKeyFingerprint"),
            field("kemCipherText"),
            field("wrappedKey"),
        )
        .unwrap();
        let opened = derive_container_kek_wrapping_key_pair(DEEP, &opened).unwrap();
        let opened = json!(encode_canonical_base64(&opened.public_key));
        assert_eq!(opened, public_key_of(&server.folder(&json!(DEEP))));
        assert_eq!(opened != public_key_of(&deep), outdated);
    }
}
