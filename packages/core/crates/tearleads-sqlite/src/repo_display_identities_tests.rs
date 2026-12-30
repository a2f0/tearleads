#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::display_identities::{
    DisplayIdentityQuery, load_org_directory_display_names, resolve_display_identities,
    short_display_id,
};
use tearleads_client::repos::org_read_model::{
    ApplyOrgReadModelInput, OrgDirectoryUserRow, OrgDirectoryUserStatus, OrgReadModelMode,
    OrgReadModelStateRow, apply_org_read_model_response,
};
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, replace_own_device_labels};
use tearleads_client::schema::ensure_full_database_schema;

use crate::NativeSqliteConnection;

const ORG: &str = "00000000-0000-4000-8000-000000000001";
const DOMAIN: &str = "https://api.tearleads.test";
const SELF_UID: &str = "11111111-1111-4111-8111-111111111111";
const ADA_UID: &str = "22222222-2222-4222-8222-222222222222";
const BOB_UID: &str = "33333333-3333-4333-8333-333333333333";
const CAROL_UID: &str = "44444444-4444-4444-8444-444444444444";
const UNKNOWN_UID: &str = "99999999-9999-4999-8999-999999999999";
const DEV_THIS: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEV_OTHER: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DEV_UNKNOWN: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

fn open_db() -> NativeSqliteConnection {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut conn, 1_765_000_000_000).unwrap();
    conn
}

fn dir_user(
    user_id: &str,
    status: OrgDirectoryUserStatus,
    profile_doc: Option<&str>,
) -> OrgDirectoryUserRow {
    OrgDirectoryUserRow {
        organization_id: ORG.to_owned(),
        user_id: user_id.to_owned(),
        sort_order: 0,
        signing_key_fingerprint: format!("sig-{user_id}"),
        encapsulation_key_fingerprint: format!("enc-{user_id}"),
        is_personal_organization_owner: false,
        created_at: "2026-04-01T00:00:00Z".to_owned(),
        status,
        profile_document_id: profile_doc.map(str::to_owned),
        joined_at: "2026-04-01T00:00:00Z".to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
        disabled_at: None,
        disabled_by_user_id: None,
        leave_request: None,
        two_factor_required: false,
        user_key_epoch: None,
    }
}

struct ContactProjectionSeed<'a> {
    local_id: &'a str,
    document_id: &'a str,
    title: &'a str,
    updated_at: &'a str,
    nickname: &'a str,
    first_name: &'a str,
    last_name: &'a str,
}

fn insert_contact_projection(conn: &mut NativeSqliteConnection, seed: &ContactProjectionSeed<'_>) {
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_projection" (
             local_id, document_id, container_id, organization_id, document_kind,
             title, updated_at
           ) VALUES (?1, ?2, 'ctr-roster', ?3, 'contact', ?4, ?5)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(seed.local_id.to_owned()),
            SqlValue::Text(seed.document_id.to_owned()),
            SqlValue::Text(ORG.to_owned()),
            SqlValue::Text(seed.title.to_owned()),
            SqlValue::Text(seed.updated_at.to_owned()),
        ],
    })
    .unwrap();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "contact_projection" (
             local_id, first_name, last_name, nickname, birthday, is_self, updated_at
           ) VALUES (?1, ?2, ?3, ?4, '', 0, ?5)"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(seed.local_id.to_owned()),
            SqlValue::Text(seed.first_name.to_owned()),
            SqlValue::Text(seed.last_name.to_owned()),
            SqlValue::Text(seed.nickname.to_owned()),
            SqlValue::Text(seed.updated_at.to_owned()),
        ],
    })
    .unwrap();
}

fn seed_org_directory(conn: &mut NativeSqliteConnection) {
    let roster_slot =
        tearleads_core::keying::container::derive_organization_roster_profile_container_system_slot(
            ORG,
        )
        .unwrap();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "containers" (
             id, organization_id, parent_id, system_slot, effective_access_level,
             root_lane_member, local_created_at, local_updated_at
           ) VALUES ('ctr-roster', ?1, NULL, ?2, 'read', 1, '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(ORG.to_owned()),
            SqlValue::Text(roster_slot),
        ],
    })
    .unwrap();
    let _ = apply_org_read_model_response(
        conn,
        &ApplyOrgReadModelInput {
            organization_id: ORG.to_owned(),
            requester_user_id: SELF_UID.to_owned(),
            is_org_admin: false,
            requested_cursor: None,
            mode: OrgReadModelMode::Snapshot,
            state: OrgReadModelStateRow {
                organization_id: ORG.to_owned(),
                cursor: "cur-1".to_owned(),
                profile_document_id: None,
                member_group_id: "grp-members".to_owned(),
                member_group_state_hash: "sh-mem".to_owned(),
                organization_state_hash: "sh-org".to_owned(),
                organization_state_version: 1,
                organization_key_epoch: 1,
                organization_key_fingerprint: "fp-org".to_owned(),
                organization_member_count: 4,
                updated_at: "2026-04-01T00:00:01Z".to_owned(),
            },
            directory_users: Some(vec![
                dir_user(SELF_UID, OrgDirectoryUserStatus::Active, Some("doc-self")),
                dir_user(ADA_UID, OrgDirectoryUserStatus::Active, Some("doc-ada")),
                dir_user(BOB_UID, OrgDirectoryUserStatus::Disabled, Some("doc-bob")),
                dir_user(CAROL_UID, OrgDirectoryUserStatus::Active, Some("doc-carol")),
            ]),
            groups: Some(vec![]),
            replaced_memberships: vec![],
            deleted_group_ids: vec![],
            grants: Some(vec![]),
        },
    )
    .unwrap();
}

fn seed_sample_contact_profiles(conn: &mut NativeSqliteConnection) {
    let self_local = format!("org-profile:{ORG}:{SELF_UID}");
    let ada_local = format!("org-profile:{ORG}:{ADA_UID}");
    let bob_local = format!("org-profile:{ORG}:{BOB_UID}");
    let carol_local = format!("org-profile:{ORG}:{CAROL_UID}");
    for seed in [
        ContactProjectionSeed {
            local_id: &self_local,
            document_id: "doc-self",
            title: "Alice Founder",
            updated_at: "2026-04-02T00:00:00Z",
            nickname: "",
            first_name: "Alice",
            last_name: "Founder",
        },
        ContactProjectionSeed {
            local_id: "org-profile-hydration:doc-ada",
            document_id: "doc-ada",
            title: "Newer Hydration Shell",
            updated_at: "2026-04-10T00:00:00Z",
            nickname: "",
            first_name: "",
            last_name: "",
        },
        ContactProjectionSeed {
            local_id: &ada_local,
            document_id: "doc-ada",
            title: "  Ada Lovelace  ",
            updated_at: "2026-04-01T00:00:00Z",
            nickname: "",
            first_name: "",
            last_name: "",
        },
        ContactProjectionSeed {
            local_id: &bob_local,
            document_id: "doc-bob",
            title: "Untitled contact",
            updated_at: "2026-04-02T00:00:00Z",
            nickname: "",
            first_name: "Bob",
            last_name: "Ross",
        },
        ContactProjectionSeed {
            local_id: &carol_local,
            document_id: "doc-carol",
            title: CAROL_UID,
            updated_at: "2026-04-02T00:00:00Z",
            nickname: "",
            first_name: "",
            last_name: "",
        },
    ] {
        insert_contact_projection(conn, &seed);
    }
}

#[test]
fn resolve_display_identities_ranks_canonical_rows_and_filters_placeholders() {
    let mut conn = open_db();
    seed_org_directory(&mut conn);
    seed_sample_contact_profiles(&mut conn);

    let dir_names = load_org_directory_display_names(&mut conn, ORG).unwrap();
    assert_eq!(
        dir_names.get(SELF_UID).map(String::as_str),
        Some("Alice Founder")
    );
    assert_eq!(
        dir_names.get(ADA_UID).map(String::as_str),
        Some("Ada Lovelace")
    );
    assert_eq!(dir_names.get(BOB_UID).map(String::as_str), Some("Bob Ross"));
    assert!(!dir_names.contains_key(CAROL_UID));

    let user_ids = vec![
        SELF_UID.to_owned(),
        ADA_UID.to_owned(),
        ADA_UID.to_owned(),
        BOB_UID.to_owned(),
        CAROL_UID.to_owned(),
        UNKNOWN_UID.to_owned(),
    ];
    let resolved = resolve_display_identities(
        &mut conn,
        &DisplayIdentityQuery {
            organization_id: Some(ORG),
            identity_trust_domain: Some(DOMAIN),
            requester_user_id: Some(SELF_UID),
            user_ids: &user_ids,
            device_ids: &[],
        },
    )
    .unwrap();

    assert_eq!(resolved.users.len(), 5);
    assert!(resolved.users[0].is_self);
    assert_eq!(
        resolved.users[0].display_name.as_deref(),
        Some("Alice Founder")
    );
    assert_eq!(resolved.users[0].fallback_label, "You");
    assert_eq!(
        resolved.users[1].display_name.as_deref(),
        Some("Ada Lovelace")
    );
    assert_eq!(
        resolved.users[1].profile_document_id.as_deref(),
        Some("doc-ada")
    );
    assert_eq!(resolved.users[2].display_name.as_deref(), Some("Bob Ross"));
    assert_eq!(resolved.users[2].roster_status.as_deref(), Some("disabled"));
    assert_eq!(resolved.users[3].display_name, None);
    assert_eq!(
        resolved.users[3].fallback_label,
        short_display_id(CAROL_UID)
    );
    assert_eq!(resolved.users[4].roster_status, None);
    assert_eq!(
        resolved.users[4].fallback_label,
        short_display_id(UNKNOWN_UID)
    );
}

fn resolve_users(
    conn: &mut NativeSqliteConnection,
    requester_user_id: &str,
    user_ids: &[String],
) -> tearleads_client::repos::display_identities::ResolvedDisplayIdentities {
    resolve_display_identities(
        conn,
        &DisplayIdentityQuery {
            organization_id: Some(ORG),
            identity_trust_domain: Some(DOMAIN),
            requester_user_id: Some(requester_user_id),
            user_ids,
            device_ids: &[],
        },
    )
    .unwrap()
}

#[test]
fn resolve_display_identities_treats_you_placeholder_as_unnamed_for_peers() {
    let mut conn = open_db();
    seed_org_directory(&mut conn);
    let founder_local = format!("org-profile:{ORG}:{SELF_UID}");
    insert_contact_projection(
        &mut conn,
        &ContactProjectionSeed {
            local_id: &founder_local,
            document_id: "doc-self",
            title: "You",
            updated_at: "2026-04-02T00:00:00Z",
            nickname: "You",
            first_name: "",
            last_name: "",
        },
    );

    let dir_names = load_org_directory_display_names(&mut conn, ORG).unwrap();
    assert!(!dir_names.contains_key(SELF_UID));

    let ids = vec![SELF_UID.to_owned()];
    // Peer view: unnamed founder must never appear as "You".
    let peer_view = resolve_users(&mut conn, ADA_UID, &ids);
    assert_eq!(peer_view.users.len(), 1);
    assert!(!peer_view.users[0].is_self);
    assert_eq!(peer_view.users[0].display_name, None);
    assert_eq!(
        peer_view.users[0].fallback_label,
        short_display_id(SELF_UID)
    );

    // Self view: still falls back to "You".
    let self_view = resolve_users(&mut conn, SELF_UID, &ids);
    assert!(self_view.users[0].is_self);
    assert_eq!(self_view.users[0].display_name, None);
    assert_eq!(self_view.users[0].fallback_label, "You");
}

fn seed_doc_projection(
    conn: &mut NativeSqliteConnection,
    local_id: &str,
    document_id: &str,
    container_id: &str,
    kind: &str,
    title: &str,
) {
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "document_projection" (
             local_id, document_id, container_id, organization_id, document_kind,
             title, updated_at
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, '2026-04-02T00:00:00Z')"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(local_id.to_owned()),
            SqlValue::Text(document_id.to_owned()),
            SqlValue::Text(container_id.to_owned()),
            SqlValue::Text(ORG.to_owned()),
            SqlValue::Text(kind.to_owned()),
            SqlValue::Text(title.to_owned()),
        ],
    })
    .unwrap();
}

#[test]
fn resolve_display_identities_ignores_non_contact_profile_documents() {
    let mut conn = open_db();
    seed_org_directory(&mut conn);
    seed_doc_projection(
        &mut conn,
        "loc-secret-note",
        "doc-ada",
        "ctr-roster",
        "note",
        "Secret Note Title",
    );
    assert!(
        !load_org_directory_display_names(&mut conn, ORG)
            .unwrap()
            .contains_key(ADA_UID)
    );
    let resolved = resolve_users(&mut conn, SELF_UID, &[ADA_UID.to_owned()]);
    assert_eq!(resolved.users[0].display_name, None);
    assert_eq!(resolved.users[0].fallback_label, short_display_id(ADA_UID));
}

#[test]
fn resolve_display_identities_ignores_contact_outside_roster_profiles_root() {
    let mut conn = open_db();
    seed_org_directory(&mut conn);
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "containers" (
             id, organization_id, parent_id, system_slot, effective_access_level,
             root_lane_member, local_created_at, local_updated_at
           ) VALUES ('ctr-personal-contacts', ?1, 'ctr-root', NULL, 'admin', 0, '2026-04-01T00:00:00Z', '2026-04-01T00:00:00Z')"#
            .to_owned(),
        bindings: vec![SqlValue::Text(ORG.to_owned())],
    })
    .unwrap();
    // Dishonest server points `doc-ada` at a personal contact outside Roster Profiles.
    seed_doc_projection(
        &mut conn,
        "loc-personal-contact",
        "doc-ada",
        "ctr-personal-contacts",
        "contact",
        "Personal Contact Spoof",
    );
    assert!(
        !load_org_directory_display_names(&mut conn, ORG)
            .unwrap()
            .contains_key(ADA_UID)
    );
    let resolved = resolve_users(&mut conn, SELF_UID, &[ADA_UID.to_owned()]);
    assert_eq!(resolved.users[0].display_name, None);
    assert_eq!(resolved.users[0].fallback_label, short_display_id(ADA_UID));
}

#[test]
fn resolve_display_identities_resolves_own_device_labels_and_signer_fallbacks() {
    let mut conn = open_db();
    conn.exec(&SqlQuery {
        sql: r#"INSERT INTO "user_device_enrollments" (
             identity_trust_domain, user_id, status, device_id,
             signing_public_key, signing_private_key,
             encapsulation_public_key, encapsulation_secret_key,
             key_epoch_secrets, chain_version, chain_state_hash, updated_at
           ) VALUES (?1, ?2, 'enrolled', ?3, 'sig-pub', 'sig-priv', 'enc-pub', 'enc-sec', '[]', 1, ?4, '2026-04-02T00:00:00Z')"#
            .to_owned(),
        bindings: vec![
            SqlValue::Text(DOMAIN.to_owned()),
            SqlValue::Text(SELF_UID.to_owned()),
            SqlValue::Text(DEV_THIS.to_owned()),
            SqlValue::Text("a".repeat(64)),
        ],
    })
    .unwrap();
    replace_own_device_labels(
        &mut conn,
        DOMAIN,
        SELF_UID,
        &[
            OwnDeviceLabelRecord {
                identity_trust_domain: DOMAIN.to_owned(),
                user_id: SELF_UID.to_owned(),
                device_id: DEV_THIS.to_owned(),
                label: Some("MacBook Pro".to_owned()),
                descriptor_json: None,
                updated_at: "2026-04-02T00:00:00Z".to_owned(),
            },
            OwnDeviceLabelRecord {
                identity_trust_domain: DOMAIN.to_owned(),
                user_id: SELF_UID.to_owned(),
                device_id: DEV_OTHER.to_owned(),
                label: None,
                descriptor_json: Some(r#"{"os":"macOS","platform":"desktop"}"#.to_owned()),
                updated_at: "2026-04-02T00:00:00Z".to_owned(),
            },
        ],
    )
    .unwrap();

    let signer_this = format!("device:{DEV_THIS}:{}", "f".repeat(64));
    let device_ids = vec![
        signer_this.clone(),
        DEV_OTHER.to_owned(),
        "root".to_owned(),
        DEV_UNKNOWN.to_owned(),
        "root".to_owned(),
    ];
    let resolved = resolve_display_identities(
        &mut conn,
        &DisplayIdentityQuery {
            organization_id: None,
            identity_trust_domain: Some(DOMAIN),
            requester_user_id: Some(SELF_UID),
            user_ids: &[],
            device_ids: &device_ids,
        },
    )
    .unwrap();

    assert_eq!(resolved.devices.len(), 4);
    assert_eq!(resolved.devices[0].device_id, signer_this);
    assert_eq!(
        resolved.devices[0].device_label.as_deref(),
        Some("MacBook Pro")
    );
    assert_eq!(resolved.devices[0].fallback_label, "MacBook Pro");
    assert!(resolved.devices[0].is_current_device);
    assert_eq!(
        resolved.devices[1].device_label.as_deref(),
        Some("Desktop (macOS)")
    );
    assert!(!resolved.devices[1].is_current_device);
    assert_eq!(resolved.devices[2].fallback_label, "Root key");
    assert_eq!(
        resolved.devices[3].fallback_label,
        format!("Device {}", short_display_id(DEV_UNKNOWN))
    );
}

#[test]
fn format_own_device_label_rejects_numeric_descriptor_values() {
    let rec = OwnDeviceLabelRecord {
        identity_trust_domain: DOMAIN.to_owned(),
        user_id: SELF_UID.to_owned(),
        device_id: DEV_OTHER.to_owned(),
        label: None,
        descriptor_json: Some(r#"{"platform":"desktop","version":1}"#.to_owned()),
        updated_at: "2026-04-02T00:00:00Z".to_owned(),
    };
    assert_eq!(
        tearleads_client::repos::own_device_labels::format_own_device_label(&rec),
        None
    );
}
