//! Alice's folder with one document of hers, and the states it can have.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_core::canonical::StringMap;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::share_container_at;
use crate::sync::tests::sync_container_test_helpers::{
    SplitMixRng, UserActor, make_named_root_plan, make_root_plan,
};
use crate::test_support::TestRng;

use crate::sync::keys::content_key_signer_fixture::{
    BundleSpec, DOC, LinkedDocument, ORG, SIGNED_AT, content_key_bundle, document_projection,
    link_document,
};
use crate::sync::mutations::{ContainerRotationPlanInput, build_container_revoke_plan};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;

pub(in crate::sync) const FIRST_KEY: [u8; 32] = [0x11; 32];

pub(in crate::sync) struct Folder {
    pub(in crate::sync) rng: SplitMixRng,
    pub(in crate::sync) alice: UserActor,
    pub(in crate::sync) bob: UserActor,
    pub(in crate::sync) created: Value,
    pub(in crate::sync) document: LinkedDocument,
}

impl Folder {
    pub(in crate::sync) fn new() -> Self {
        let mut keys = TestRng(31);
        let alice = UserActor::new(&mut keys, ORG, "alice", "dev-a");
        let bob = UserActor::new(&mut keys, ORG, "bob", "dev-b");
        Self::of(alice, bob)
    }

    /// `alice`'s folder, before she gave `bob` access. The document in it can also
    /// stand for its name.
    pub(in crate::sync) fn of(alice: UserActor, bob: UserActor) -> Self {
        let created =
            make_named_root_plan(&mut TestRng(32), ORG, "ctr-root", DOC, &alice).writer_projection;
        let mut rng = SplitMixRng(0xD0C);
        let document = link_document(&mut rng, &created, &alice, &FIRST_KEY, None);
        Self {
            rng,
            alice,
            bob,
            created,
            document,
        }
    }

    /// The folder once Alice gave Bob `level` access.
    pub(in crate::sync) fn shared_with_bob(&mut self, level: &str) -> Value {
        let (rng, created) = (&mut self.rng, &self.created);
        share_container_at(rng, created, &self.alice, &self.bob, level, SIGNED_AT).0
    }

    /// Puts the document into this folder, which Bob may write to, and then into a
    /// private one of `alice`. Returns the document before that, the private folder
    /// and this one.
    pub(in crate::sync) fn in_two_folders(
        &mut self,
        alice: &UserActor,
    ) -> (LinkedDocument, Value, Value) {
        let shared = self.shared_with_bob("write");
        let private = make_root_plan(&mut TestRng(7), ORG, "ctr-private", alice).writer_projection;
        let first = link_document(&mut self.rng, &shared, alice, &FIRST_KEY, None);
        self.document = link_document(&mut self.rng, &private, alice, &FIRST_KEY, Some(&first));
        (first, private, shared)
    }

    /// `folder` once Alice removed Bob, which gave it a new key.
    pub(in crate::sync) fn without_bob(&mut self, folder: &Value) -> Value {
        build_container_revoke_plan(
            &PureRustBulkCrypto,
            &mut self.rng,
            &ContainerRotationPlanInput {
                projection: folder,
                keyring_entries_override: None,
                author: &self.alice.author,
                caller_keys: &self.alice.caller_keys(),
                user_targets: &StringMap::from([("alice".to_owned(), self.alice.target.clone())]),
                group_policies: &StringMap::new(),
                known_keks: &StringMap::new(),
                signed_at: SIGNED_AT,
                checkpoints: &RecipientCheckpoints::none(),
            },
            "user",
            "bob",
        )
        .unwrap()
        .writer_projection
    }

    pub(in crate::sync) fn bundle(&mut self, spec: &BundleSpec<'_>) -> Value {
        content_key_bundle(&mut self.rng, &self.document, spec)
    }

    /// What the server answers for the document with the key of `spec`, while its
    /// folders are at `current`.
    pub(in crate::sync) fn serve(&mut self, spec: &BundleSpec<'_>, current: &[&Value]) -> Value {
        let bundle = self.bundle(spec);
        let cited: Vec<&Value> = spec.opening.iter().chain(spec.targets).copied().collect();
        document_projection(&self.document, current, &cited, &bundle)
    }

    /// The document with Alice's first key, in the folder as she made it.
    pub(in crate::sync) fn serve_first_key(&mut self) -> Value {
        let (alice, created) = (twin(&self.alice), self.created.clone());
        let spec = BundleSpec {
            signer: &alice,
            epoch: 1,
            key: &FIRST_KEY,
            opening: &[&created],
            targets: &[&created],
        };
        self.serve(&spec, &[&created])
    }
}

/// The same user, as a value that outlives a change to the folder.
pub(in crate::sync) fn twin(user: &UserActor) -> UserActor {
    UserActor {
        author: user.author.clone(),
        target: user.target.clone(),
        kem_sk: user.kem_sk.clone(),
    }
}
