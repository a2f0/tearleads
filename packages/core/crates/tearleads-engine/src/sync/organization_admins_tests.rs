//! A server that appends a state to a group of the organization, signed by the
//! admin of another group that the server made up.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::RefCell;
use std::rc::Rc;

use serde_json::Value;
use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest};
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use crate::admin::http::AdminHttpClient;
use crate::admin::policy_history::{
    PrincipalHistoryFetchRequest, VerifiedPrincipalHistorySummary,
    fetch_and_verify_principal_policy_history,
};
use crate::admin::policy_mutations_ops::{
    AddGroupMemberInput, GroupPolicyUpdateContext, InitialOrgPolicyInput,
    build_add_group_member_policy, build_initial_organization_policy,
};
use crate::admin::policy_types::{PrincipalHeadRef, SignedPrincipalPolicyOutput};
use crate::admin_group_commit_fixtures::SIGNED_AT;
use crate::admin_policy_tests::snapshot_from_output;
use crate::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, EVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    init_group,
};
use crate::sync_container_query_helpers::encode_container_query_response;
use crate::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, SplitMixRng, UserActor, ack_from_mutation_request,
    authed_mock_client,
};
use crate::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

use super::crypto_dek::unwrap_document_dek_from_targets;
use super::crypto_kek_wrap::unwrap_container_kek_from_wrap;
use super::executor::DefaultSyncLaneExecutor;
use super::executor_doc_ops::{SignedDocumentCreatePlan, build_document_create_plan_with_id};
use super::executor_principals::parse_verified_group_policy_ref;
use super::executor_trust::fetch_and_verify_container_projection;
use super::folder_key_currency::new_document::extract_target_container;
use super::http::SessionContext;
use super::mutations::{
    ContainerMutationAuthor, ContainerShareRecipient, GroupPrincipalPolicyRef, UserEncryptionTarget,
};
use super::organization_admins_folder_fixtures::keys_in;
use super::principal_sync::PrincipalPolicySignerKey;
use super::projections_wire::HeldProjectionCitations;
use super::step_recipient_refresh_fixtures::{
    CLOCK, Folder, Repaired, cited_version, cites_an_older_group, repair_document_while,
};
use super::step_repair_stale_tests::lane_of;
use super::{SyncError, hex_lower};

/// The group that the server made up.
pub(super) const FOREIGN: &str = "66666666-6666-4666-8666-666666666666";
pub(super) const FOLDER: &str = "ctr-shared";

pub(super) fn actor(user: &RosterUser) -> UserActor {
    UserActor {
        author: ContainerMutationAuthor {
            organization_id: ORG_ID.to_owned(),
            signer_user_id: user.user_id.to_owned(),
            signer_device_id: "root".to_owned(),
            signer_public_key: user.root.signing_public_key.clone(),
            signer_secret_key: Zeroizing::new(user.root.signing_secret_key.to_vec()),
        },
        target: UserEncryptionTarget {
            user_id: user.user_id.to_owned(),
            user_device_state_hash: user.chain_state_hash.clone(),
            user_key_epoch: 1,
            public_key: user.enc_pk.clone(),
            key_fingerprint: hex_lower(&sha256_bytes(&user.enc_pk)),
        },
        kem_sk: Zeroizing::new(user.enc_sk.clone()),
    }
}

/// Alice's install, which has read her organization and a folder that is shared
/// with one of its groups, and the server that she talks to.
pub(super) struct Install {
    pub(super) db: NativeSqliteConnection,
    pub(super) lane: DefaultSyncLaneExecutor,
    pub(super) server: MockRosterHttp,
    pub(super) alice: UserActor,
    pub(super) founder: RosterUser,
    /// The organization's first policy.
    pub(super) directory: Rc<SignedPrincipalPolicyOutput>,
    pub(super) admins: Rc<SignedPrincipalPolicyOutput>,
    pub(super) group: &'static str,
    pub(super) folder: Folder,
    /// The group's real state.
    pub(super) held: Rc<SignedPrincipalPolicyOutput>,
    pub(super) eve: RosterUser,
    pub(super) foreign: SignedPrincipalPolicyOutput,
    /// The group's second state. Eve signed it, as the admin of [`FOREIGN`].
    pub(super) forged: SignedPrincipalPolicyOutput,
    pub(super) dir: TempTestDir,
}

impl Install {
    pub(super) fn new(name: &str, group: &'static str) -> Self {
        let mut rng = TestRng(61);
        let alice = RosterUser::create(&mut rng, ALICE);
        let signer = alice.root_signer();
        let admins = init_group(&mut rng, &signer, ADMIN_GRP, &alice);
        let members = init_group(&mut rng, &signer, MEMBER_GRP, &alice);
        let directory = founded_by(&alice, ORG_ID, [&admins.head, &members.head]);
        let mut server = MockRosterHttp::new();
        server.register_user(&alice);
        server.register_policy("organization", ORG_ID, &[&directory]);
        server.register_policy("group", ADMIN_GRP, &[&admins]);
        server.register_policy("group", MEMBER_GRP, &[&members]);

        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "engine.db", 0x21);
        for principal in [
            ("organization", ORG_ID),
            ("group", ADMIN_GRP),
            ("group", MEMBER_GRP),
        ] {
            read_on_the_page(&mut db, &mut server, &alice, principal);
        }
        let policy = group_ref(&server, group);
        let actor = actor(&alice);
        let recipient = ContainerShareRecipient::Group {
            policy: &policy,
            access_level: "write",
        };
        let folder = Folder::new(&actor, &recipient, FOLDER);
        let mut lane = lane_of(&actor);
        lane.register_user_target(actor.target.clone());

        let (admins, directory) = (Rc::new(admins), Rc::new(directory));
        let held = if group == ADMIN_GRP {
            admins.clone()
        } else {
            Rc::new(members)
        };
        let eve = RosterUser::create(&mut TestRng(66), EVE);
        let foreign = init_group(&mut rng, &eve.root_signer(), FOREIGN, &eve);
        let forged = signed_from_outside(&held, &alice, &eve, &foreign.head, &eve);
        Self {
            db,
            lane,
            server,
            alice: actor,
            founder: alice,
            directory,
            admins,
            group,
            folder,
            held,
            eve,
            foreign,
            forged,
            dir,
        }
    }

    /// The lane reads the folder, and so the group as it really is.
    pub(super) fn read_folder(&mut self) {
        self.read_folder_while(|_, _| ()).unwrap();
    }

    /// The lane reads the folder. `meanwhile` runs before the server answers a
    /// request for a policy, and gets its path.
    pub(super) fn read_folder_while(
        &mut self,
        mut meanwhile: impl FnMut(&mut MockRosterHttp, &str),
    ) -> Result<(), SyncError> {
        let (folder, server) = (&self.folder.current, &mut self.server);
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.method == HttpMethod::Get {
                meanwhile(server, &request.url);
                server.send(request).unwrap()
            } else {
                encode_container_query_response(&[folder])
            }
        });
        fetch_and_verify_container_projection(
            &mut self.lane,
            &mut self.db,
            &mut authed_mock_client(&mut http, &CLOCK),
            &mut HeldProjectionCitations::default(),
            FOLDER,
            SIGNED_AT,
        )
        .map(drop)
    }

    /// The app starts again, with what its database holds.
    pub(super) fn restart(&mut self) {
        self.lane = lane_of(&self.alice);
        self.lane.register_user_target(self.alice.target.clone());
    }

    /// From now on the server answers with what it made up.
    pub(super) fn serve_the_forgery(&mut self) {
        let server = &mut self.server;
        server.register_user(&self.eve);
        server.register_policy("group", FOREIGN, &[&self.foreign]);
        server.register_policy("group", self.group, &[&self.held, &self.forged]);
    }

    /// The lane gives the folder a new key. The server refuses the group that the
    /// request cites as out of date, and accepts one that cites the forged state.
    pub(super) fn rekey_folder(&mut self) -> Repaired {
        let forged = group_ref(&self.server, self.group);
        let server = RefCell::new(&mut self.server);
        let before = self.folder.needs_key["path"].as_array().unwrap();
        let before = before.last().unwrap()["state"].clone();
        let folder = &self.folder.needs_key;
        repair_document_while(
            &mut self.lane,
            &mut self.db,
            self.folder.document_in(&self.alice, folder),
            folder,
            |request| {
                (request.method == HttpMethod::Get)
                    .then(|| server.borrow_mut().send(request).unwrap())
            },
            |body| {
                if cited_version(body) == Some(forged.version) {
                    let ack = ack_from_mutation_request(body, Some(&before), None, None, None);
                    json_resp(200, &ack)
                } else {
                    cites_an_older_group(&forged)
                }
            },
            |_, _| (),
        )
    }

    /// The principals that an incident names.
    pub(super) fn reported(&mut self) -> Vec<String> {
        let incidents = list_security_incidents(&mut self.db, 10).unwrap();
        incidents
            .into_iter()
            .filter(|it| it.object_kind == "principal")
            .map(|it| {
                assert_eq!(it.organization_id.as_deref(), Some(ORG_ID));
                it.object_id.unwrap()
            })
            .collect()
    }

    /// `read` was refused with `code`, and only `principal` was reported.
    pub(super) fn assert_refused_as(
        &mut self,
        read: &Result<(), SyncError>,
        code: KeyingVerificationCode,
        principal: &str,
    ) {
        let Err(SyncError::Keying(refusal)) = read else {
            panic!("expected {code:?}: {read:?}");
        };
        let expected = KeyingRefusalKind::Verification(code);
        assert_eq!(refusal.kind, expected, "{refusal:?}");
        let mut reported = self.reported();
        reported.dedup();
        assert_eq!(reported, [principal]);
    }

    pub(super) fn checkpoint(&mut self, group: &str) -> Option<i64> {
        let row = get_principal_policy_checkpoint(&mut self.db, "group", group).unwrap();
        match row?.pin {
            PrincipalPolicyPin::Pinned { version, .. } => Some(version),
            PrincipalPolicyPin::OwnerOnly => None,
        }
    }

    /// A document that Alice makes in the folder as `projection` has it.
    pub(super) fn document_in(&self, projection: &Value, seed: u64) -> SignedDocumentCreatePlan {
        build_document_create_plan_with_id(
            &mut SplitMixRng(seed),
            &self.alice.author,
            projection["containerId"].as_str().unwrap(),
            &extract_target_container(projection).unwrap(),
            None,
            SIGNED_AT,
        )
        .unwrap()
    }

    /// The folder keys that the server gets out of `writes` with the key of the
    /// state it forged, by epoch.
    pub(super) fn folder_keys_the_server_opens(
        &self,
        writes: &[RecordedRequest],
    ) -> StringMap<Zeroizing<[u8; 32]>> {
        let mut opened = StringMap::new();
        let key = self.forged.principal_secret_key.as_ref().unwrap();
        for body in writes.iter().filter_map(|write| write.body.as_ref()) {
            let text = |value: &Value, name: &str| value[name].as_str().unwrap().to_owned();
            for wrap in body["wraps"].as_array().into_iter().flatten() {
                let Ok(folder_key) = unwrap_container_kek_from_wrap(
                    key,
                    &self.forged.head.key_fingerprint,
                    &text(wrap, "kemCipherText"),
                    &text(wrap, "wrappedKey"),
                ) else {
                    continue;
                };
                opened.extend(keys_in(body, folder_key));
            }
        }
        opened
    }
}

pub(super) fn opens(
    keys: &StringMap<Zeroizing<[u8; 32]>>,
    document: &SignedDocumentCreatePlan,
) -> bool {
    let bundle = &document.request["contentKeyBundle"];
    unwrap_document_dek_from_targets(
        &document.document_id,
        1,
        bundle["contentKeyCommitment"].as_str().unwrap(),
        bundle["targets"].as_array(),
        keys,
    )
    .unwrap()
    .is_some_and(|key| *key == *document.document_dek)
}

pub(super) fn group_ref(server: &MockRosterHttp, group: &str) -> GroupPrincipalPolicyRef {
    let bundle = &server.policies[&format!("/principals/group/{group}/policy")];
    parse_verified_group_policy_ref(bundle, group).unwrap()
}

/// Reads a policy as the page does, which stores it and records its state.
pub(super) fn read_on_the_page(
    db: &mut NativeSqliteConnection,
    server: &mut MockRosterHttp,
    alice: &RosterUser,
    principal: (&str, &str),
) {
    let _ = read_on_the_page_as(db, server, &[alice], principal, None).unwrap();
}

/// The same read with the keys of `signers`, and with `authority` as the group
/// whose admins may sign too.
pub(super) fn read_on_the_page_as(
    db: &mut NativeSqliteConnection,
    server: &mut MockRosterHttp,
    signers: &[&RosterUser],
    (principal_type, principal_id): (&str, &str),
    authority: Option<&Value>,
) -> Result<VerifiedPrincipalHistorySummary, SyncError> {
    const PAGE_CLOCK: FixedClock = FixedClock(1_775_100_000_000);
    let mut client = AdminHttpClient::new(ORIGIN, server, &PAGE_CLOCK).unwrap();
    let session = SessionContext {
        user_id: ALICE.to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: PAGE_CLOCK.0,
        login_ws_ticket: None,
    };
    client.set_session(session).unwrap();
    let signers: Vec<_> = signers
        .iter()
        .map(|user| PrincipalPolicySignerKey {
            user_id: user.user_id.to_owned(),
            signing_key_fingerprint: hex_lower(&sha256_bytes(&user.root.signing_public_key)),
            signing_public_key: user.root.signing_public_key.clone(),
        })
        .collect();
    fetch_and_verify_principal_policy_history(
        db,
        &mut client,
        &PrincipalHistoryFetchRequest {
            organization_id: ORG_ID,
            principal_type,
            principal_id,
            pinned_state_hash: None,
            signers: &signers,
            external_authority: authority,
            expected_references: &[],
            now_iso: NOW_ISO,
            now_epoch_ms: 1_775_100_000_000,
            stage_id: None,
        },
    )
}

/// The first policy of `organization_id` as `founder` would found it.
pub(super) fn founded_by(
    founder: &RosterUser,
    organization_id: &str,
    [admins, members]: [&PrincipalHeadRef; 2],
) -> SignedPrincipalPolicyOutput {
    build_initial_organization_policy(
        &mut TestRng(71),
        &founder.root_signer(),
        &InitialOrgPolicyInput {
            organization_id,
            admin_group_id: &admins.principal_id,
            member_group_id: &members.principal_id,
            group_heads: &[admins.clone(), members.clone()],
            founder_projection: &founder.projection("admin"),
            founder_target: &founder.target(),
            signed_at: NOW_ISO,
        },
    )
    .unwrap()
}

/// The next state of a group that has only `founder` in it, signed by `signer` as
/// an admin of `authority`. It adds `added` as an admin and has a new key.
///
/// The server can do this alone, with an account and a group of its own.
pub(super) fn signed_from_outside(
    held: &SignedPrincipalPolicyOutput,
    founder: &RosterUser,
    signer: &RosterUser,
    authority: &PrincipalHeadRef,
    added: &RosterUser,
) -> SignedPrincipalPolicyOutput {
    let held = snapshot_from_output(held, vec![founder.projection("admin")], Vec::new());
    build_add_group_member_policy(
        &mut TestRng(67),
        &signer.root_signer(),
        &AddGroupMemberInput {
            context: GroupPolicyUpdateContext {
                current: &held,
                external_authority: Some(authority),
                signed_at: NOW_ISO,
                container_mutations: None,
            },
            target_member: &added.projection("admin"),
            target_encryption: &added.target(),
            current_member_targets: &[founder.target()],
            signer_encryption_secret_key: None,
        },
    )
    .unwrap()
}

fn refuses_a_foreign_authority(name: &str, group: &'static str) {
    let mut install = Install::new(name, group);
    install.read_folder();
    assert_eq!(install.checkpoint(group), Some(1));
    let document = install.document_in(&install.folder.current, 1);
    install.serve_the_forgery();

    let rekeyed = install.rekey_folder();
    let keys = install.folder_keys_the_server_opens(&rekeyed.writes);
    let after = install
        .lane
        .cached_container_projection(&mut install.db, FOLDER)
        .unwrap()
        .cloned();
    let later = after.map(|projection| install.document_in(&projection, 2));
    let reached = (
        install.checkpoint(group),
        rekeyed.cited(),
        opens(&keys, &document),
        later.is_some_and(|document| opens(&keys, &document)),
    );
    assert_eq!(
        reached,
        (Some(1), vec![1], false, false),
        "(checkpoint, versions cited, opens the old document, opens the new one); \
         {} folder keys opened; {:?}",
        keys.len(),
        rekeyed.result
    );
    assert!(
        matches!(rekeyed.result, Err(SyncError::Keying(_))),
        "{:?}",
        rekeyed.result
    );
    assert_eq!(install.checkpoint(FOREIGN), None);
    assert_eq!(install.reported(), [group]);
}

#[test]
fn admins_takes_no_state_from_the_admin_of_a_foreign_group() {
    refuses_a_foreign_authority("group-authority-admins", ADMIN_GRP);
}

#[test]
fn members_takes_no_state_from_the_admin_of_a_foreign_group() {
    refuses_a_foreign_authority("group-authority-members", MEMBER_GRP);
}
