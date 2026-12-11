#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeSet;

use crate::crdt::document_shape::DocumentAttachment;
use crate::sync::hex_lower;

use super::calendar_resolve::{
    format_utc_iso_date, format_utc_iso_timestamp, resolve_seed_calendar_document, seed_tracker_row,
};
use super::deterministic::{
    CONTINUITY_NAMESPACE, derive_collaborator_recovery_key, derive_contacts_system_slot_v1,
    derive_contacts_system_slot_v2, derive_member_recovery_key,
    derive_organization_roster_profile_system_slot, derive_organization_trash_system_slot,
    derive_seed_local_id, derive_seed_uuid, derive_stable_document_id, seed_digest_bytes,
    seed_folder_id, seed_system_container_id, sha1_bytes, unique_folder_name,
};
use super::documents::{
    CONTACT_PORTRAIT_SLOT_ID, PreparedAttachment, SeedDocument, SeedDocumentAttachment,
    continuity_seed_tag,
};
use super::ordered_json::{OrderedFields, OrderedJson};
use super::spec::{SeedCalendar, SeedCalendarDateSpec, SeedCalendarEvent};

fn golden_key() -> [u8; 32] {
    let mut key = [0_u8; 32];
    for (idx, slot) in key.iter_mut().enumerate() {
        *slot = u8::try_from(idx + 1).unwrap();
    }
    key
}

#[test]
fn golden_vectors_match_typescript_bit_for_bit() {
    let key = golden_key();
    let local_id =
        derive_seed_local_id(&key, CONTINUITY_NAMESPACE, "root-1/sha-abc/note/0").unwrap();
    assert_eq!(
        local_id,
        "619c59f26d6858e31c4d98bc57604e8093b1ad92c6e13fb66bd0f2c178f02085"
    );

    let folder_uuid = derive_seed_uuid(&key, CONTINUITY_NAMESPACE, "root-1/folder/Family").unwrap();
    assert_eq!(folder_uuid, "855088de-9962-4f31-a472-354cc7c2c88e");
    assert_eq!(
        seed_folder_id(&key, "root-1", "Family").unwrap(),
        folder_uuid
    );

    assert_eq!(
        derive_stable_document_id(&local_id),
        "460f1157-9c5d-4512-97d8-94b41e112f8c"
    );
    assert_eq!(
        derive_stable_document_id("local-doc-1"),
        "aa71b799-ecfe-4355-8ff2-367ce41a436b"
    );
    assert_eq!(
        derive_stable_document_id("local-1/attachment/0"),
        "64a05bd4-9409-4205-97f5-f9998819d426"
    );

    let member_phrase = derive_member_recovery_key(&key, "rosa").unwrap();
    assert_eq!(
        member_phrase.as_str(),
        "economy reflect airport satisfy chase rich letter aware useless frown talent cat earth amused gown retire ghost lady eager invite radar pledge excite spice"
    );

    let collab_phrase = derive_collaborator_recovery_key(&key).unwrap();
    assert_eq!(
        collab_phrase.as_str(),
        "version glue dove grant shoulder auto wife magnet thought trial cluster squeeze symptom prosper such oil time gap true vast recall clean discover despair"
    );

    assert_eq!(
        derive_contacts_system_slot_v1(&key).unwrap(),
        "sys_v1_q6xFa0O8ZQB5l98K8t5Lnfl97BPHkezmD33JD6xYs9E"
    );
    assert_eq!(
        derive_contacts_system_slot_v2(&key).unwrap(),
        "sys_v1_YEU_NBHbK_Uepjn076qVmLCcrIogo7ObG-wmz2F0a_w"
    );

    // Pinned against `packages/crypto/src/organization/organizationSystemSlot.test.ts:11-21`.
    let pinned_ts_org = "00000000-0000-4000-8000-000000000001";
    assert_eq!(
        derive_organization_trash_system_slot(pinned_ts_org),
        "sys_v1_QN6iwXZi76J5Y-QeG2fCqFuf649c4_hcwfmCxceaLDM"
    );
    assert_eq!(
        derive_organization_roster_profile_system_slot(pinned_ts_org),
        "sys_v1_JD38_d_o8HZoET2G7K6ga0Xop6qjTqT0h1w4fb2RK4c"
    );

    let org_id = "11111111-1111-4111-8111-111111111111";
    assert_eq!(
        derive_organization_trash_system_slot(org_id),
        "sys_v1_7rc1ebjhgclmpqCoSqAUcc2k1zYKVgzb-Nfr6Va7v5Y"
    );
    assert_eq!(
        derive_organization_roster_profile_system_slot(org_id),
        "sys_v1_Vh42JuJY5-0d-YblJU7ijpAU9e6m1oJU8Usg49mKxYU"
    );
}

#[test]
fn continuity_seed_tag_matches_typescript_with_unsorted_json_keys() {
    // Deliberately non-alphabetical key insertion matching TS JSON.stringify order.
    let mut fields = OrderedFields::new();
    fields.insert("firstName".to_owned(), "Rosa".to_owned());
    fields.insert("lastName".to_owned(), "Diaz".to_owned());
    fields.insert(
        "avatarPhotoSlotId".to_owned(),
        CONTACT_PORTRAIT_SLOT_ID.to_owned(),
    );

    let mut row = OrderedFields::new();
    row.insert("recordType".to_owned(), "address".to_owned());
    row.insert("label".to_owned(), "Home".to_owned());
    row.insert("street".to_owned(), "123 Oak St".to_owned());

    let doc = SeedDocument {
        key: "contact/0".to_owned(),
        kind: "contact".to_owned(),
        text: None,
        fields: Some(fields),
        rows: Some(vec![row]),
        attachments: vec![SeedDocumentAttachment {
            file: "rosa.jpg".to_owned(),
            mime_type: "image/jpeg".to_owned(),
            slot: Some(CONTACT_PORTRAIT_SLOT_ID.to_owned()),
            avatar: false,
            multiple: None,
        }],
        relative_dates: None,
    };

    let bytes = b"fake-jpeg-bytes".to_vec();
    let prepared = vec![PreparedAttachment {
        intent: DocumentAttachment {
            name: "rosa.jpg".to_owned(),
            mime_type: Some("image/jpeg".to_owned()),
            slot_id: CONTACT_PORTRAIT_SLOT_ID.to_owned(),
            byte_length: bytes.len() as u64,
            content_sha256: seed_digest_bytes(&bytes),
        },
        bytes,
    }];

    assert_eq!(
        continuity_seed_tag(&doc, &prepared),
        "e657defa30649abfa711355a706e15cdef51799569c9d798110d17f87cd1beac"
    );
}

#[test]
fn calendar_seed_tag_and_relative_dates_match_typescript() {
    let ev1_raw = OrderedJson::parse(
        r#"{"title":"Dentist","start":{"kind":"offsetDays","days":3},"startTime":"09:30","endTime":"10:15"}"#,
    )
    .unwrap();
    let ev2_raw = OrderedJson::parse(
        r#"{"title":"Team Sync","start":{"kind":"firstWeekdayOfMonth","weekday":1,"monthOffset":0},"allDay":true,"repeat":"monthly"}"#,
    )
    .unwrap();
    let cal = SeedCalendar {
        name: "Family Calendar".to_owned(),
        description: Some("Shared schedule".to_owned()),
        color: "blue".to_owned(),
        time_zone: "America/Chicago".to_owned(),
        events: vec![
            SeedCalendarEvent {
                title: "Dentist".to_owned(),
                start: SeedCalendarDateSpec::OffsetDays { days: 3 },
                all_day: None,
                start_time: Some("09:30".to_owned()),
                end_time: Some("10:15".to_owned()),
                duration_days: None,
                notes: None,
                location: None,
                repeat: None,
                repeat_interval: None,
                raw_json: ev1_raw,
            },
            SeedCalendarEvent {
                title: "Team Sync".to_owned(),
                start: SeedCalendarDateSpec::FirstWeekdayOfMonth {
                    weekday: 1,
                    month_offset: Some(0),
                },
                all_day: Some(true),
                start_time: None,
                end_time: None,
                duration_days: None,
                notes: None,
                location: None,
                repeat: Some("monthly".to_owned()),
                repeat_interval: None,
                raw_json: ev2_raw,
            },
        ],
    };

    let resolved_a =
        resolve_seed_calendar_document(&cal, "folder/0/calendar/0", "2026-06-10").unwrap();
    let resolved_b =
        resolve_seed_calendar_document(&cal, "folder/0/calendar/0", "2026-07-05").unwrap();

    // Seed tag is date-independent and matches TypeScript bit-for-bit.
    assert_eq!(
        continuity_seed_tag(&resolved_a, &[]),
        "394d02c786cdeca03abe7fd0f942242379d52084c5354ff46b7d2d661828d528"
    );
    assert_eq!(
        continuity_seed_tag(&resolved_a, &[]),
        continuity_seed_tag(&resolved_b, &[])
    );

    let rows_a = resolved_a.rows.as_ref().unwrap();
    assert_eq!(rows_a.len(), 2);
    assert_eq!(rows_a.first().unwrap().get("startDate"), Some("2026-06-13"));
    // First Monday (weekday 1) of June 2026 is 2026-06-01.
    assert_eq!(rows_a.get(1).unwrap().get("startDate"), Some("2026-06-01"));

    // MonthDay with positive month_offset rolls over December into next year.
    let rollover_cal = SeedCalendar {
        name: "Rollover".to_owned(),
        description: None,
        color: "#10b981".to_owned(),
        time_zone: "UTC".to_owned(),
        events: vec![SeedCalendarEvent {
            title: "New Year Check".to_owned(),
            start: SeedCalendarDateSpec::MonthDay {
                day: 15,
                month_offset: Some(1),
            },
            all_day: Some(true),
            start_time: None,
            end_time: None,
            duration_days: Some(2),
            notes: None,
            location: None,
            repeat: None,
            repeat_interval: None,
            raw_json: OrderedJson::parse(
                r#"{"title":"New Year Check","start":{"kind":"monthDay","day":15,"monthOffset":1},"allDay":true,"durationDays":2}"#,
            )
            .unwrap(),
        }],
    };
    let roll_doc = resolve_seed_calendar_document(&rollover_cal, "cal/0", "2026-12-10").unwrap();
    let roll_row = roll_doc.rows.as_ref().unwrap().first().unwrap();
    assert_eq!(roll_row.get("startDate"), Some("2027-01-15"));
    assert_eq!(roll_row.get("endDate"), Some("2027-01-17"));
}

#[test]
fn ordered_json_preserves_insertion_order_and_escapes() {
    let raw = r#"{"z":1,"a":"hello \"world\"\n\u0041\uD83D\uDE00","m":[true,false,null,-42,3.5]}"#;
    let parsed = OrderedJson::parse(raw).unwrap();
    let serialized = parsed.to_json_string();
    assert_eq!(
        serialized,
        r#"{"z":1,"a":"hello \"world\"\nA😀","m":[true,false,null,-42,3.5]}"#
    );

    // Integral finite floats & JS fixed/exponential boundary parity (`1e-6`, `1e-7`, `1e21`).
    let floats = OrderedJson::parse(
        r#"{"a":3.0,"b":1e2,"c":-0.0,"d":-42.0,"e":3.5,"f":1e-6,"g":1e-7,"h":1e21}"#,
    )
    .unwrap();
    assert_eq!(
        floats.to_json_string(),
        r#"{"a":3,"b":100,"c":0,"d":-42,"e":3.5,"f":0.000001,"g":1e-7,"h":1e+21}"#
    );
}

#[test]
fn sha1_rfc3174_vectors_and_system_container_id_isolation() {
    assert_eq!(
        hex_lower(&sha1_bytes(b"")),
        "da39a3ee5e6b4b0d3255bfef95601890afd80709"
    );
    assert_eq!(
        hex_lower(&sha1_bytes(b"abc")),
        "a9993e364706816aba3e25717850c26c9cd0d89d"
    );
    assert_eq!(
        hex_lower(&sha1_bytes(
            b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
        )),
        "84983e441c3bd26ebaae4aa1f95129e5e54670f1"
    );

    let key = golden_key();
    assert_ne!(
        seed_system_container_id(&key, "root-1", "contacts").unwrap(),
        seed_folder_id(&key, "root-1", "Contacts").unwrap()
    );
}

#[test]
fn tracker_row_and_utc_formatting_and_unique_folder_names() {
    // Strips trailing UTC `Z` or `[+-]HH:MM` offset, leaving recorded wall clock.
    let mut utc_row = OrderedFields::new();
    utc_row.insert("measuredAt".to_owned(), "2026-04-01T07:30:00Z".to_owned());
    utc_row.insert("weight".to_owned(), "168.4".to_owned());
    let normalized_utc = seed_tracker_row(&utc_row).unwrap();
    assert_eq!(
        normalized_utc.get("measuredAt"),
        Some("2026-04-01T07:30:00")
    );
    assert_eq!(normalized_utc.get("weight"), Some("168.4"));

    let mut offset_row = OrderedFields::new();
    offset_row.insert("measuredAt".to_owned(), "2026-04-01T07:30-05:00".to_owned());
    assert_eq!(
        seed_tracker_row(&offset_row).unwrap().get("measuredAt"),
        Some("2026-04-01T07:30")
    );

    // Invalid timestamp or out-of-range offset rejected.
    let mut bad_row = OrderedFields::new();
    bad_row.insert("measuredAt".to_owned(), "not-a-date".to_owned());
    assert!(seed_tracker_row(&bad_row).is_err());
    let mut bad_offset = OrderedFields::new();
    bad_offset.insert("measuredAt".to_owned(), "2026-04-01T07:30+25:00".to_owned());
    assert!(seed_tracker_row(&bad_offset).is_err());

    // Epoch formatting (2026-04-01T00:00:00.000Z == 1775001600000 ms).
    assert_eq!(format_utc_iso_date(1_775_001_600_000), "2026-04-01");
    assert_eq!(
        format_utc_iso_timestamp(1_775_001_600_123),
        "2026-04-01T00:00:00.123Z"
    );

    let mut siblings = BTreeSet::new();
    assert_eq!(unique_folder_name("Family", &siblings), "Family");
    siblings.insert("Family".to_owned());
    assert_eq!(unique_folder_name("Family", &siblings), "Family (2)");
    siblings.insert("Family (2)".to_owned());
    assert_eq!(unique_folder_name("Family", &siblings), "Family (3)");
}
