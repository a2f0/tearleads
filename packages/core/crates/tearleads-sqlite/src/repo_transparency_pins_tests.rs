#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::persistence::migrations::LocalSchemaState;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::transparency_pins::{
    ExpectedTransparencyPin, TransparencyLogPin, TransparencyLogPinAdvance,
    VerifiedCandidateWitnessed, advance_transparency_log_pin_cas, get_transparency_log_pin,
    list_transparency_log_pins, merge_verified_transparency_log_pin_monotonic,
};
use tearleads_client::schema::{
    CANONICAL_LOCAL_SCHEMA_MIGRATIONS, LOCAL_SCHEMA_LATEST_VERSION, ensure_all_client_tables,
    migrate_local_schema, migrate_local_schema_subset,
};
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    PinnedWitnessKey, SignedTransparencyCheckpoint, UnsignedTransparencyCheckpoint,
    UnwitnessedCheckpointEntry, UnwitnessedCheckpointQueue, WitnessCosignatureAlgorithm,
    ed25519_public_key_from_seed, sign_transparency_checkpoint, sign_witness_cosignature_ed25519,
    verify_witness_quorum,
};

use crate::NativeSqliteConnection;

const LOG_ID: &str = "transparency.tearleads.com/v1/prod";
const SHARD_LOG_ID: &str = "transparency.tearleads.com/v1/prod/shards/org-alpha";
const UPDATED_AT: &str = "2026-12-29T12:00:00.000Z";

fn build_cp(
    log_id: &str,
    tree_size: u64,
    root: u8,
    map: Option<u8>,
    witness_ts: Option<u64>,
) -> SignedTransparencyCheckpoint {
    let (pk, sk) = ml_dsa87_keygen(&[0x71u8; 32]).unwrap();
    let unsigned = UnsignedTransparencyCheckpoint {
        log_id: log_id.to_owned(),
        tree_size,
        log_root: encode_lower_hex(&[root; 32]),
        map_root: map.map(|b| encode_lower_hex(&[b; 32])),
        issued_at: UPDATED_AT.to_owned(),
        log_key_fingerprint: encode_lower_hex(&sha256_bytes(&pk)),
    };
    let note = unsigned.to_c2sp_note_body().unwrap();
    let mut signed = sign_transparency_checkpoint(unsigned, &sk, &[], true, None).unwrap();
    if let Some(ts) = witness_ts {
        signed.witness_cosignatures.push(
            sign_witness_cosignature_ed25519("w1.tearleads.com/v1", &[0x72u8; 32], &note, ts)
                .unwrap(),
        );
    }
    signed
}

fn try_advance(
    conn: &mut NativeSqliteConnection,
    expected: &ExpectedTransparencyPin,
    seen: &SignedTransparencyCheckpoint,
    witnessed: Option<&SignedTransparencyCheckpoint>,
    now_unix_seconds: u64,
) -> Result<TransparencyLogPin, RepoError> {
    let pinned = [PinnedWitnessKey {
        witness_id: "w1.tearleads.com/v1".to_owned(),
        algorithm: WitnessCosignatureAlgorithm::Ed25519CosignatureV1,
        public_key: ed25519_public_key_from_seed(&[0x72u8; 32]).to_vec(),
    }];
    let quorum = witnessed.map(|cp| {
        let note = cp.unsigned.to_c2sp_note_body().unwrap();
        verify_witness_quorum(
            &note,
            &cp.witness_cosignatures,
            &pinned,
            1,
            now_unix_seconds,
        )
        .unwrap()
    });
    let candidate_witnessed = witnessed
        .zip(quorum.as_ref())
        .map(|(checkpoint, quorum)| VerifiedCandidateWitnessed { checkpoint, quorum });
    advance_transparency_log_pin_cas(
        conn,
        &TransparencyLogPinAdvance {
            expected,
            candidate_seen: seen,
            candidate_witnessed,
            now_unix_seconds,
            updated_at: UPDATED_AT,
        },
    )
}

#[test]
fn migration_v36_to_v37_creates_transparency_log_pins_table() {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    let up_to_v36 = &CANONICAL_LOCAL_SCHEMA_MIGRATIONS[..35];
    assert_eq!(up_to_v36.last().unwrap().version, 36);
    let _ = migrate_local_schema_subset(&mut conn, up_to_v36, 1_000, |_| Ok(())).unwrap();

    let state = migrate_local_schema(&mut conn, 2_000).unwrap();
    assert_eq!(
        state,
        LocalSchemaState::Behind {
            version: 36,
            pending_versions: (37..=LOCAL_SCHEMA_LATEST_VERSION).collect(),
        }
    );
    assert_eq!(
        migrate_local_schema(&mut conn, 3_000).unwrap(),
        LocalSchemaState::Current {
            version: LOCAL_SCHEMA_LATEST_VERSION,
        }
    );
    assert_eq!(get_transparency_log_pin(&mut conn, LOG_ID).unwrap(), None);
}

fn seed_pin_db() -> (
    NativeSqliteConnection,
    TransparencyLogPin,
    SignedTransparencyCheckpoint,
    SignedTransparencyCheckpoint,
) {
    let mut conn = NativeSqliteConnection::open_memory().unwrap();
    ensure_all_client_tables(&mut conn, 1_000).unwrap();
    let wit10 = build_cp(LOG_ID, 10, 0x10, Some(0xa0), Some(1_000));
    let seen15 = build_cp(LOG_ID, 15, 0x15, Some(0xa5), None);
    let initial = try_advance(
        &mut conn,
        &ExpectedTransparencyPin::default(),
        &seen15,
        Some(&wit10),
        1_050,
    )
    .unwrap();
    (conn, initial, seen15, wit10)
}

fn candidate_pin(
    seen: SignedTransparencyCheckpoint,
    wit: SignedTransparencyCheckpoint,
    unwitnessed: &[(u64, u64)],
) -> TransparencyLogPin {
    let entries = unwitnessed
        .iter()
        .map(
            |&(tree_size, first_seen_unix_seconds)| UnwitnessedCheckpointEntry {
                tree_size,
                first_seen_unix_seconds,
            },
        )
        .collect();
    TransparencyLogPin {
        log_id: LOG_ID.to_owned(),
        latest_seen_checkpoint: seen,
        latest_witnessed_checkpoint: Some(wit),
        unwitnessed_checkpoints: UnwitnessedCheckpointQueue::from_entries(entries).unwrap(),
        updated_at: UPDATED_AT.to_owned(),
    }
}

#[test]
fn transparency_log_pins_repo_roundtrips_cas_advance_and_listing() {
    let (mut conn, initial, _, _) = seed_pin_db();
    assert_eq!(
        get_transparency_log_pin(&mut conn, LOG_ID)
            .unwrap()
            .as_ref(),
        Some(&initial)
    );
    assert_eq!(initial.unwitnessed_checkpoints.entries().len(), 1);

    let shard5 = build_cp(SHARD_LOG_ID, 5, 0x05, None, Some(1_060));
    let _ = try_advance(
        &mut conn,
        &ExpectedTransparencyPin::default(),
        &shard5,
        Some(&shard5),
        1_060,
    )
    .unwrap();
    let listed = list_transparency_log_pins(&mut conn).unwrap();
    assert_eq!(
        listed.iter().map(|p| p.log_id.as_str()).collect::<Vec<_>>(),
        vec![LOG_ID, SHARD_LOG_ID]
    );

    let wit16 = build_cp(LOG_ID, 16, 0x16, Some(0xa6), Some(1_200));
    let advanced = try_advance(
        &mut conn,
        &ExpectedTransparencyPin::from_pin(Some(&initial)),
        &wit16,
        Some(&wit16),
        1_200,
    )
    .unwrap();
    assert_eq!(advanced.unwitnessed_checkpoints.entries(), []);
    assert_eq!(advanced.latest_seen_checkpoint.unsigned.tree_size, 16);
}

#[test]
fn transparency_log_pins_repo_refuses_conflict_equivocation_rollback_and_corrupt_row() {
    let (mut conn, initial, seen15, wit10) = seed_pin_db();
    let expected = ExpectedTransparencyPin::from_pin(Some(&initial));

    let seen16 = build_cp(LOG_ID, 16, 0x16, Some(0xa6), None);
    assert!(matches!(
        try_advance(
            &mut conn,
            &ExpectedTransparencyPin::default(),
            &seen16,
            Some(&wit10),
            1_100
        ),
        Err(RepoError::Conflict(_))
    ));

    let fork_map = build_cp(LOG_ID, 15, 0x15, Some(0xff), None);
    assert!(matches!(
        try_advance(&mut conn, &expected, &fork_map, Some(&wit10), 1_100),
        Err(RepoError::EquivocationDetected(_))
    ));

    let wit9 = build_cp(LOG_ID, 9, 0x09, Some(0xa9), Some(900));
    assert!(matches!(
        try_advance(&mut conn, &expected, &seen15, Some(&wit9), 1_100),
        Err(RepoError::RollbackDetected(_))
    ));
    assert_eq!(
        get_transparency_log_pin(&mut conn, LOG_ID)
            .unwrap()
            .as_ref(),
        Some(&initial)
    );

    let _ = conn
        .exec(&SqlQuery {
            sql: r#"UPDATE "transparency_log_pins" SET unwitnessed_checkpoints_json = 'bad' WHERE log_id = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(LOG_ID.to_owned())],
        })
        .unwrap();
    assert!(matches!(
        get_transparency_log_pin(&mut conn, LOG_ID),
        Err(RepoError::CorruptRow(_))
    ));
}

#[test]
fn merge_verified_transparency_log_pin_monotonic_preserves_newer_live_pin_and_first_seen() {
    let (mut conn, live, _, _) = seed_pin_db();
    assert_eq!(live.latest_seen_checkpoint.unsigned.tree_size, 15);
    assert_eq!(
        live.unwitnessed_checkpoints.oldest_age_seconds(1_200),
        Some(150)
    );

    // Merging an older seen/witnessed pin with a relaxed later firstSeen must
    // neither downgrade live seen/witnessed checkpoints nor relax firstSeen.
    let older = candidate_pin(
        build_cp(LOG_ID, 12, 0x12, Some(0xa2), None),
        build_cp(LOG_ID, 8, 0x08, Some(0xa8), Some(900)),
        &[(12, 9_999)],
    );
    merge_verified_transparency_log_pin_monotonic(&mut conn, &older).unwrap();
    let after_older = get_transparency_log_pin(&mut conn, LOG_ID)
        .unwrap()
        .unwrap();
    assert_eq!(after_older.latest_seen_checkpoint.unsigned.tree_size, 15);
    assert_eq!(
        after_older
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .unsigned
            .tree_size,
        10
    );
    assert_eq!(
        after_older
            .unwitnessed_checkpoints
            .oldest_age_seconds(1_200),
        Some(150)
    );

    // Merging a fresher witness cosignature at equal witnessed size 10 and a
    // newer seen checkpoint 18 with an earlier firstSeen for 15 advances seen,
    // retains the fresher witness timestamp, and preserves the earliest firstSeen.
    let newer = candidate_pin(
        build_cp(LOG_ID, 18, 0x18, Some(0xa8), None),
        build_cp(LOG_ID, 10, 0x10, Some(0xa0), Some(2_500)),
        &[(15, 1_020), (18, 1_180)],
    );
    merge_verified_transparency_log_pin_monotonic(&mut conn, &newer).unwrap();
    let after_newer = get_transparency_log_pin(&mut conn, LOG_ID)
        .unwrap()
        .unwrap();
    assert_eq!(after_newer.latest_seen_checkpoint.unsigned.tree_size, 18);
    assert_eq!(
        after_newer
            .latest_witnessed_checkpoint
            .as_ref()
            .unwrap()
            .witness_cosignatures[0]
            .timestamp_unix_seconds,
        2_500
    );
    assert_eq!(
        after_newer
            .unwitnessed_checkpoints
            .oldest_age_seconds(1_200),
        Some(180)
    );
}
