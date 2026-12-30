//! Folders that are shared by name with Carol, who removed a device.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::rc::Rc;

use serde_json::Value;
use tearleads_client::repos::checkpoints::pin_principal_policy_owner;

use crate::sync::mutations::{
    ContainerShareRecipient, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use crate::sync::tests::sync_container_query_helpers::{share_container_at, share_container_to};
use crate::sync::tests::sync_container_stale_projection_helpers::{NOW, folder_in, opened_with};
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, UserActor, make_group_policy};
use crate::sync::tests::sync_device_chain_tests::{DeviceChainFixture, device_chain_fixture_for};
use crate::test_support::TestRng;

use super::fixture::{DOCUMENT, Removed, SUB, devices_of};
use super::repair_tests::{create_the_note, sync_the_note};
use super::server_fixture::{Lane, Sent, Server, sync_the_file};
use crate::sync::SyncError;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::trust::people_with_newer_keys::SpentOnKeys;

pub(super) const FOLDER_READ: &str = "/containers/writer-projections/query";
pub(super) const DOCUMENT_READ: &str = "/documents/writer-projections/query";
pub(super) const REKEY_ROOT: &str = "/containers/ctr-root/rekey";
pub(super) const REKEY_SUB: &str = "/containers/ctr-sub/rekey";

/// People whom Alice's device has never met. Reading one takes two requests.
pub(super) fn strangers(count: u8) -> Vec<Rc<DeviceChainFixture>> {
    let stranger = |number: u8| {
        let user_id = format!("77777777-7777-4777-8777-7777777777{number:02}");
        Rc::new(device_chain_fixture_for(user_id.leak(), 0x60 + 2 * number))
    };
    (0..count).map(stranger).collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Write {
    NewNote,
    Edit,
    File,
}

pub(super) const EVERY_WRITE: [Write; 3] = [Write::NewNote, Write::Edit, Write::File];

/// `ROOT` is shared with Carol and with a group, and `SUB` is in it.
pub(super) struct Shared {
    pub(super) case: Removed,
    pub(super) root: Value,
    pub(super) sub: Value,
    /// Carol with the key that she has since the removal.
    pub(super) carol: UserActor,
    pub(super) group: GroupPrincipalPolicyRef,
}

impl Shared {
    pub(super) fn new() -> Self {
        Self::with_sub(|_, sub| sub)
    }

    pub(super) fn with_sub(then: impl FnOnce(&Removed, Value) -> Value) -> Self {
        let mut case = Removed::new();
        pin_principal_policy_owner(&mut case.world.db, "group", "staff", "org-1").unwrap();
        let (alice, carol) = (&case.world.alice, &case.world.carol);
        let rng = &mut SplitMixRng(0xCA);
        let (group, ..) = make_group_policy(&mut TestRng(45), "staff", &[]);
        let staff = ContainerShareRecipient::Group {
            policy: &group,
            access_level: "write",
        };
        let (root, _) = share_container_to(rng, &case.world.current, alice, &staff, NOW);
        let (root, _) = share_container_at(rng, &root, alice, carol, "read", NOW);
        let sub = then(&case, folder_in(&mut TestRng(95), &root, SUB, alice));
        let mut newer = UserActor::new(&mut TestRng(77), "org-1", "carol", "dev-c");
        newer.target.user_key_epoch = 2;
        newer.target.user_device_state_hash = "c2".repeat(32);
        Self {
            case,
            root,
            sub,
            carol: newer,
            group,
        }
    }

    /// `SUB` is shared with Dana too.
    pub(super) fn with_dana_below() -> Self {
        let mut shared = Self::new();
        shared.sub = shared.shared_with_dana(SUB);
        shared
    }

    /// The folder `id` in `ROOT`, shared with Dana.
    pub(super) fn shared_with_dana(&self, id: &str) -> Value {
        let dana = UserActor::new(&mut TestRng(61), "org-1", "dana", "dev-d");
        let alice = &self.case.world.alice;
        let folder = folder_in(&mut TestRng(95), &self.root, id, alice);
        share_container_at(&mut SplitMixRng(0xDA), &folder, alice, &dana, "read", NOW).0
    }

    /// `folder` shared with this many people more, whom no device of Alice has met.
    pub(super) fn shared_with_a_crowd(&self, folder: &Value, count: u8) -> Value {
        let alice = &self.case.world.alice;
        (0..count).fold(folder.clone(), |folder, number| {
            let user_id = format!("person-{number}");
            let person = UserActor::new(&mut TestRng(100 + number), "org-1", &user_id, "dev-p");
            let rng = &mut SplitMixRng(0xCD00 + u64::from(number));
            share_container_at(rng, &folder, alice, &person, "read", NOW).0
        })
    }

    /// `SUB` is shared with Carol, and `ROOT` is not.
    pub(super) fn below() -> Self {
        Self::below_at("read")
    }

    /// [`Self::below`] at `access_level`.
    pub(super) fn below_at(access_level: &str) -> Self {
        let mut shared = Self::by_nobody();
        let carol = shared.case.world.carol.target.clone();
        shared.share_sub(&carol, access_level);
        shared
    }

    /// Neither folder is shared by name.
    pub(super) fn by_nobody() -> Self {
        let mut shared = Self::new();
        shared.root = shared.case.world.current.clone();
        let alice = &shared.case.world.alice;
        shared.sub = folder_in(&mut TestRng(95), &shared.root, SUB, alice);
        shared
    }

    /// Shares `SUB` with `target` as Alice did before.
    pub(super) fn share_sub(&mut self, target: &UserEncryptionTarget, access_level: &str) {
        let recipient = ContainerShareRecipient::User {
            target,
            access_level,
        };
        let epoch = self.sub["path"][1]["state"]["epoch"].as_u64().unwrap();
        let (rng, alice) = (&mut SplitMixRng(0xCB00 + epoch), &self.case.world.alice);
        self.sub = share_container_to(rng, &self.sub, alice, &recipient, NOW).0;
    }

    pub(super) fn unaware_lane_for(&self, user: &UserActor) -> DefaultSyncLaneExecutor {
        let mut exec = self.case.lane_for(user);
        exec.register_group_policy(self.group.clone());
        exec
    }

    /// The lane of `user`, which has heard of the removal.
    pub(super) fn lane_for(&self, user: &UserActor) -> DefaultSyncLaneExecutor {
        let mut exec = self.unaware_lane_for(user);
        exec.register_user_target(self.carol.target.clone());
        let mut devices = devices_of(&self.case.world.carol);
        let newest = self.carol.target.user_device_state_hash.clone();
        devices.state_hashes_by_version.push((2, newest));
        devices.head_version = 2;
        let _ = exec
            .trusted_chain_histories
            .insert("carol".to_owned(), devices);
        exec
    }

    pub(super) fn server(&self, document: &Value) -> Server {
        Server::of(&[&self.root, &self.sub], Some(document))
    }

    /// Has `exec` write in `SUB`, as often as `times` says.
    pub(super) fn write(
        &mut self,
        exec: DefaultSyncLaneExecutor,
        server: &Server,
        write: Write,
        times: usize,
    ) -> Sent {
        self.write_after(
            exec,
            server,
            write,
            &vec![|_: &mut DefaultSyncLaneExecutor| {}; times],
        )
    }

    /// Has `exec` write in `SUB` after each of these `events`.
    pub(super) fn write_after(
        &mut self,
        exec: DefaultSyncLaneExecutor,
        server: &Server,
        write: Write,
        events: &[impl Fn(&mut DefaultSyncLaneExecutor)],
    ) -> Sent {
        let made = (write != Write::NewNote).then_some(DOCUMENT);
        self.case.write_note(made, SUB);
        let mut blobs = (write == Write::File).then(|| {
            self.case.nothing_queued();
            self.case.attach_file()
        });
        self.case.run(exec, server, |l: &mut Lane<'_, '_>| {
            events.iter().zip(1..).try_for_each(|(event, number)| {
                // The app makes a client for each write.
                l.client.spent_on_keys = SpentOnKeys::default();
                event(l.exec);
                match (write, &mut blobs) {
                    (Write::File, Some(blobs)) => match sync_the_file(l, blobs) {
                        // The server keeps the file, and its answer lacks this.
                        Err(SyncError::Protocol(why)) if why.contains("bind ack missing") => Ok(()),
                        // It takes no file a second time.
                        Err(SyncError::HttpStatus(http)) if http.status == 500 => Ok(()),
                        other => other,
                    },
                    (Write::Edit, _) => {
                        if number > 1 {
                            Removed::edit_the_note(l.db, number);
                        }
                        sync_the_note(l)
                    }
                    _ => match create_the_note(l, SUB) {
                        // The server keeps every new note, and answers with an error.
                        Err(SyncError::HttpStatus(http)) if http.status == 500 => Ok(()),
                        other => other,
                    },
                }
            })
        })
    }

    /// How many folder keys in `sent` Carol's key opens: the one from before the removal,
    /// and the one from after it.
    pub(super) fn opened_by_carol(&self, sent: &Sent) -> [usize; 2] {
        [&self.case.world.carol, &self.carol].map(|carol| {
            let key = (&carol.kem_sk[..], carol.target.key_fingerprint.as_str());
            opened_with(&sent.requests, &[key])
        })
    }
}

impl Sent {
    pub(super) fn rekeys(&self) -> Vec<&str> {
        let mut steps = self.steps();
        steps.retain(|step| step.ends_with("/rekey"));
        steps
    }

    /// How often `route` was asked.
    pub(super) fn count(&self, route: &str) -> usize {
        self.steps().iter().filter(|step| **step == route).count()
    }

    /// How many edits each sync has sent.
    pub(super) fn edits(&self) -> Vec<usize> {
        let sent = |body: &Value| body["outgoingUpdates"].as_array().map_or(0, Vec::len);
        self.bodies("/sync").into_iter().map(sent).collect()
    }

    /// The write itself was sent, and nothing went wrong.
    pub(super) fn assert_written(&self, write: Write, label: &str) {
        assert!(self.result.is_ok(), "{label}: {:?}", self.result);
        let route = match write {
            Write::NewNote => "/documents",
            Write::Edit => "/sync",
            Write::File => "/attachment-bindings",
        };
        let steps = self.steps();
        assert!(
            steps.iter().any(|it| it.ends_with(route)),
            "{label}: {steps:?}"
        );
    }
}
