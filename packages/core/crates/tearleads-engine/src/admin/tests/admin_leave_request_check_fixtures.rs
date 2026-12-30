#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::Value;
use tearleads_client::ports::{
    HttpPort, HttpRequest, HttpResponse, PortError, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, upsert_trusted_user_identity_pin,
};
use tearleads_client::repos::leave_request_checks::list_unchecked_leave_requests;
use tearleads_client::repos::org_read_model::load_org_directory_users;
use tearleads_sqlite::NativeSqliteConnection;

use super::admin_policy_tests::snapshot_from_output;
use super::admin_roster_vouching_fixtures::{
    ADMIN_GRP, ALICE, CAROL, DAVE, MEMBER_GRP, MockRosterHttp, NOW_ISO, ORG_ID, ORIGIN, RosterUser,
    add_member, init_group,
};
use crate::admin::http::AdminHttpClient;
use crate::admin::leave_request_check::{LeaveRequestCheckReport, check_pending_leave_requests};
use crate::admin::org_leave::{OrganizationLeaveMembersHead, sign_organization_leave_request};
use crate::admin::policy_mutations_ops::{
    GroupPolicyUpdateContext, InitialOrgPolicyInput, RemoveGroupMemberInput,
    build_initial_organization_policy, build_remove_group_member_policy,
};
use crate::admin::policy_types::{PrincipalSigner, SignedPrincipalPolicyOutput};
use crate::admin::roster_vouching::{VerifyRosterRecipientInput, verify_roster_vouched_recipient};
use crate::sync::SyncError;
use crate::sync::http::SessionContext;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

/// Alice runs the organization. Carol is a member beside Dave, who asks to leave.
pub(crate) struct World {
    pub(crate) rng: TestRng,
    pub(crate) alice: RosterUser,
    pub(crate) carol: RosterUser,
    pub(crate) dave: RosterUser,
    pub(crate) members: Vec<SignedPrincipalPolicyOutput>,
    pub(crate) http: MockRosterHttp,
    pub(crate) db: NativeSqliteConnection,
    _dir: TempTestDir,
}

impl World {
    pub(crate) fn new(seed: u8) -> Self {
        let mut rng = TestRng(seed);
        let alice = RosterUser::create(&mut rng, ALICE);
        let carol = RosterUser::create(&mut rng, CAROL);
        let dave = RosterUser::create(&mut rng, DAVE);
        let dir = TempTestDir::new("leave-requests");
        let mut db = open_chacha_db(&dir, "alice.db", 0x11);
        let _ = upsert_trusted_user_identity_pin(&mut db, &alice.pin(IdentityPinProvenance::Link))
            .unwrap();
        let mut http = MockRosterHttp::new();
        for user in [&alice, &carol, &dave] {
            http.register_user(user);
        }
        let first = init_group(&mut rng, &alice.root_signer(), MEMBER_GRP, &alice);
        let mut world = Self {
            rng,
            alice,
            carol,
            dave,
            members: vec![first],
            http,
            db,
            _dir: dir,
        };
        world.add(CAROL, &[]);
        world.add(DAVE, &[CAROL]);
        world.publish();
        world
    }

    pub(crate) fn add(&mut self, user_id: &str, beside: &[&str]) {
        let user = |id: &str| if id == CAROL { &self.carol } else { &self.dave };
        let mut current = vec![(&self.alice, "admin")];
        current.extend(beside.iter().map(|id| (user(id), "member")));
        let next = add_member(
            &mut self.rng,
            &self.alice.root_signer(),
            self.members.last().unwrap(),
            &current,
            (user(user_id), "member"),
            &self.alice.enc_sk,
        );
        self.members.push(next);
    }

    /// Removes one of Carol and Dave. The other one stays.
    pub(crate) fn remove(&mut self, user_id: &str) {
        let stays = if user_id == CAROL {
            &self.dave
        } else {
            &self.carol
        };
        let current = snapshot_from_output(
            self.members.last().unwrap(),
            vec![
                self.alice.projection("admin"),
                self.carol.projection("member"),
                self.dave.projection("member"),
            ],
            vec![],
        );
        let next = build_remove_group_member_policy(
            &mut self.rng,
            &self.alice.root_signer(),
            &RemoveGroupMemberInput {
                admin_group_id: ADMIN_GRP,
                context: GroupPolicyUpdateContext {
                    current: &current,
                    external_authority: None,
                    signed_at: NOW_ISO,
                    container_mutations: None,
                },
                removed_user_id: user_id,
                remaining_member_targets: &[self.alice.target(), stays.target()],
            },
        )
        .unwrap();
        self.members.push(next);
    }

    /// Serves the member history as it is now, and the directory's Members head.
    pub(crate) fn publish(&mut self) {
        let head = self.members.last().unwrap().head.clone();
        let admins = init_group(
            &mut self.rng,
            &self.alice.root_signer(),
            ADMIN_GRP,
            &self.alice,
        );
        let org = build_initial_organization_policy(
            &mut self.rng,
            &self.alice.root_signer(),
            &InitialOrgPolicyInput {
                organization_id: ORG_ID,
                admin_group_id: ADMIN_GRP,
                member_group_id: MEMBER_GRP,
                group_heads: &[admins.head.clone(), head.clone()],
                founder_projection: &self.alice.projection("admin"),
                founder_target: &self.alice.target(),
                signed_at: NOW_ISO,
            },
        )
        .unwrap();
        self.http.register_policy("organization", ORG_ID, &[&org]);
        self.http.register_policy("group", ADMIN_GRP, &[&admins]);
        let states: Vec<_> = self.members.iter().collect();
        self.http.register_policy("group", MEMBER_GRP, &states);
        let fp = "a".repeat(64);
        self.exec(
            r#"INSERT OR REPLACE INTO "organization_read_model_state"
                 (organization_id, cursor, profile_document_id, member_group_id,
                  member_group_state_hash, organization_state_hash, organization_state_version,
                  organization_key_epoch, organization_key_fingerprint,
                  organization_member_count, updated_at)
               VALUES (?1, 'c', NULL, ?2, ?3, ?4, 1, 1, ?4, 3, ?5)"#,
            &[ORG_ID, MEMBER_GRP, &head.state_hash, &fp, NOW_ISO],
        );
    }

    pub(crate) fn exec(&mut self, sql: &str, bindings: &[&str]) {
        let _ = self
            .db
            .exec(&SqlQuery {
                sql: sql.to_owned(),
                bindings: bindings
                    .iter()
                    .map(|value| SqlValue::Text((*value).to_owned()))
                    .collect(),
            })
            .unwrap();
    }

    /// A request in Dave's name that cites the Members head as it is now.
    pub(crate) fn request(
        &mut self,
        device_id: &str,
        public_key: &[u8],
        secret_key: &[u8],
    ) -> Value {
        let head = &self.members.last().unwrap().head;
        sign_organization_leave_request(
            &mut self.rng,
            &PrincipalSigner {
                user_id: DAVE,
                device_id,
                signing_public_key: public_key,
                signing_secret_key: secret_key,
                checkpoints: RecipientCheckpoints::none(),
            },
            ORG_ID,
            NOW_ISO,
            &OrganizationLeaveMembersHead {
                principal_id: MEMBER_GRP.to_owned(),
                version: head.version,
                key_epoch: head.key_epoch,
                state_hash: head.state_hash.clone(),
                key_fingerprint: head.key_fingerprint.clone(),
            },
        )
        .unwrap()
        .to_json()
    }

    pub(crate) fn device_signed(&mut self) -> Value {
        let name = self.dave.device_signer_id();
        let (pk, sk) = (
            self.dave.device_sig_pk.clone(),
            self.dave.device_sig_sk.clone(),
        );
        self.request(&name, &pk, &sk)
    }

    pub(crate) fn list_in_directory(&mut self, user_id: &str, request: &Value) {
        let fp = "b".repeat(64);
        self.exec(
            r#"INSERT OR REPLACE INTO "organization_read_model_directory_users"
                 (organization_id, user_id, sort_order, signing_key_fingerprint,
                  encapsulation_key_fingerprint, is_personal_organization_owner, created_at,
                  status, joined_at, updated_at, leave_request, two_factor_required)
               VALUES (?1, ?2, 0, ?3, ?3, 0, ?4, 'active', ?4, ?4, ?5, 0)"#,
            &[ORG_ID, user_id, &fp, NOW_ISO, &request.to_string()],
        );
    }

    pub(crate) fn check(&mut self) -> Result<LeaveRequestCheckReport, SyncError> {
        let clock = FixedClock(1_775_100_000_000);
        self.http.requests.clear();
        let mut client = AdminHttpClient::new(ORIGIN, &mut self.http, &clock).unwrap();
        client.set_session(session(ALICE)).unwrap();
        check_pending_leave_requests(&mut self.db, &mut client, ORG_ID, NOW_ISO)
    }

    /// Runs roster vouching with Alice's device key pre-seeded while
    /// `/auth/device-states/{ALICE}` fails with HTTP 503, exercising
    /// `verify_org_genesis_founder`'s transient-error handling directly.
    pub(crate) fn verify_dave_with_alice_device_503(&mut self, device_fp: &str) -> SyncError {
        struct Device503<'a>(&'a mut MockRosterHttp);
        impl HttpPort for Device503<'_> {
            fn send(&mut self, req: &HttpRequest) -> Result<HttpResponse, PortError> {
                if req.url.contains(&format!("/auth/device-states/{ALICE}")) {
                    return Ok(crate::sync::tests::sync_transport_tests::json_resp(
                        503,
                        &serde_json::json!({ "error": "unavailable" }),
                    ));
                }
                self.0.send(req)
            }
        }
        let clock = FixedClock(1_775_100_000_000);
        let mut failing = Device503(&mut self.http);
        let mut client = AdminHttpClient::new(ORIGIN, &mut failing, &clock).unwrap();
        client.set_session(session(ALICE)).unwrap();
        let seeded = [PrincipalPolicySignerKey {
            user_id: ALICE.to_owned(),
            signing_key_fingerprint: device_fp.to_owned(),
            signing_public_key: self.alice.device_sig_pk.clone(),
        }];
        verify_roster_vouched_recipient(
            &mut self.db,
            &mut client,
            &VerifyRosterRecipientInput {
                organization_id: ORG_ID,
                user_id: DAVE,
                members_group_id: None,
                members_state_hash: None,
                signers: &seeded,
                operation: "organization.leave_request.verify",
                now_iso: NOW_ISO,
            },
        )
        .unwrap_err()
    }

    pub(crate) fn shown(&mut self) -> Vec<String> {
        load_org_directory_users(&mut self.db, ORG_ID)
            .unwrap()
            .into_iter()
            .filter(|user| user.leave_request.is_some())
            .map(|user| user.user_id)
            .collect()
    }

    pub(crate) fn unchecked(&mut self) -> usize {
        list_unchecked_leave_requests(&mut self.db, ORG_ID)
            .unwrap()
            .len()
    }
}

pub(crate) fn session(user_id: &str) -> SessionContext {
    SessionContext {
        user_id: user_id.to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: 1_775_000_000_000,
        login_ws_ticket: None,
    }
}
