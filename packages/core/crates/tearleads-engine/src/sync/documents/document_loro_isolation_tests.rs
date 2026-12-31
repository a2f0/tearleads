//! End-to-end tests for durable Loro crash-window tracking, multi-update crash
//! isolation, 3-lifetime convergence to final void, and `CleanRead` attempt
//! clearing (`formal/tla/document-sync/VoidUpdateProgress.tla`, `#3194`).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use std::panic::{AssertUnwindSafe, catch_unwind};

use tearleads_client::ports::{BulkCryptoBackend, BulkCryptoPort, PortError, StoragePort};
use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, LoroRuntimeAttemptInput, LoroWindowKind, has_open_loro_window_for_lifetime,
    list_foreign_loro_windows, record_loro_runtime_attempt, write_loro_window,
};
use tearleads_client::repos::verdicts::{
    MAX_LORO_RUNTIME_ATTEMPTS, get_document_sync_progress, list_final_void_update_ids,
    list_recorded_import_voids,
};
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_version_vector, export_updates_since};
use crate::editing::history::read_document_history_view;
use crate::sync::document_loro_isolation::{
    ClaimForeignLoroWindowsInput, ClaimedOrphanSummary, LoroReadWindowScope, LoroWindowPolicy,
    claim_foreign_loro_windows_with_policy, open_loro_window, read_isolating_page_limit,
};
use crate::sync::document_pull::{
    DOCUMENT_VERDICT_JUDGE, judge_and_apply_pulled_document_page_in_window,
};
use crate::sync::document_sync_wire::{
    DocumentSyncPullPageWire, DocumentSyncResponseWire, DocumentSyncUpdateWire,
};
use crate::sync::tail_settlement::reconstruct_document_from_storage;
use crate::sync::tests::sync_document_voids_tests::{
    build_encrypted_wire_update, make_apply_input, make_doc_auths, make_single_dek,
    make_valid_note_update_bytes, make_writer_keys,
};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

pub(in crate::sync) const APP: &str = "notes";
pub(in crate::sync) const DOC_ID: &str = "doc-iso-1";
pub(in crate::sync) const LOCAL_ID: &str = "loc-iso-1";
pub(in crate::sync) const ORG_ID: &str = "org-1";
pub(in crate::sync) const NOW: &str = "2026-04-01T00:00:00Z";
const U1_ID: &str = "11111111-1111-4111-8111-111111111111";
const U2_ID: &str = "22222222-2222-4222-8222-222222222222";
const U3_ID: &str = "33333333-3333-4333-8333-333333333333";
const UCLEAN_ID: &str = "44444444-4444-4444-8444-444444444444";

struct AbortOnNthOpenCrypto {
    abort_on_open: usize,
    opens: Cell<usize>,
}

impl AbortOnNthOpenCrypto {
    fn abort_on(nth: usize) -> Self {
        Self {
            abort_on_open: nth,
            opens: Cell::new(0),
        }
    }
}

impl BulkCryptoPort for AbortOnNthOpenCrypto {
    fn backend(&self) -> BulkCryptoBackend {
        PureRustBulkCrypto.backend()
    }
    fn aes_256_gcm_seal(
        &self,
        k: &[u8],
        iv: &[u8],
        aad: &[u8],
        pt: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        PureRustBulkCrypto.aes_256_gcm_seal(k, iv, aad, pt)
    }
    fn aes_256_gcm_open(
        &self,
        k: &[u8],
        iv: &[u8],
        aad: &[u8],
        ct: &[u8],
    ) -> Result<Vec<u8>, PortError> {
        let nth = self.opens.get() + 1;
        self.opens.set(nth);
        assert!(self.abort_on_open != nth, "simulated Loro abort #{nth}");
        PureRustBulkCrypto.aes_256_gcm_open(k, iv, aad, ct)
    }
    fn sha256(&self, data: &[u8]) -> [u8; 32] {
        PureRustBulkCrypto.sha256(data)
    }
}

fn make_sequential_note_updates(texts: &[&str]) -> Vec<Vec<u8>> {
    let doc = create_document_with_peer_id(404).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    let mut prev_vv = None;
    texts
        .iter()
        .map(|text| {
            set_document_text(&doc, text).unwrap();
            let bytes = export_updates_since(&doc, prev_vv.as_deref()).unwrap();
            prev_vv = Some(encode_version_vector(&doc));
            bytes
        })
        .collect()
}

fn make_page(
    updates: Vec<DocumentSyncUpdateWire>,
    has_more: bool,
    through_update_count: i64,
    through_update_id: Option<&str>,
) -> DocumentSyncResponseWire {
    DocumentSyncResponseWire {
        document_id: DOC_ID.to_owned(),
        accepted_outgoing_update_ids: Vec::new(),
        accepted_outgoing_update_created_at: None,
        commit_lsn: Some("0/1".to_owned()),
        commit_lsn_tracked: true,
        content_key_bundles: Vec::new(),
        pull_page: DocumentSyncPullPageWire {
            has_more,
            next_cursor: has_more.then(|| "cursor-next".to_owned()),
            through_update_count,
            through_update_id: through_update_id.map(str::to_owned),
            ..DocumentSyncPullPageWire::default()
        },
        updates,
    }
}

pub(in crate::sync) fn scope<'a>(
    lifetime_id: &'a str,
    window_id: &'a str,
) -> LoroReadWindowScope<'a> {
    LoroReadWindowScope {
        lifetime_id,
        window_id,
        counts: true,
    }
}

pub(in crate::sync) fn claim_for(
    db: &mut impl StoragePort,
    local_id: &str,
    life: &str,
) -> ClaimedOrphanSummary {
    claim_foreign_loro_windows_with_policy(
        db,
        &ClaimForeignLoroWindowsInput {
            app_kind: APP,
            local_id,
            document_id: DOC_ID,
            own_lifetime_id: life,
            judge: DOCUMENT_VERDICT_JUDGE,
            now_iso: NOW,
            policy: LoroWindowPolicy::CountVisibleDeaths,
        },
    )
    .unwrap()
}

pub(in crate::sync) fn record_attempt(
    db: &mut impl StoragePort,
    local_id: &str,
    uid: &str,
) -> Option<i64> {
    record_loro_runtime_attempt(
        db,
        &LoroRuntimeAttemptInput {
            app_kind: APP,
            local_id,
            document_id: DOC_ID,
            update_id: uid,
            judge: DOCUMENT_VERDICT_JUDGE,
            message: "crash",
            now_iso: NOW,
        },
    )
    .unwrap()
}

pub(in crate::sync) fn seed_window(
    db: &mut impl StoragePort,
    app: &str,
    lid: &str,
    life: &str,
    uids: &str,
    counts: bool,
) {
    let _ = write_loro_window(
        db,
        &DocumentLoroWindow {
            app_kind: app.to_owned(),
            local_id: lid.to_owned(),
            lifetime_id: life.to_owned(),
            window_id: "w-1".to_owned(),
            document_id: DOC_ID.to_owned(),
            update_ids: uids.to_owned(),
            counts,
            judge: DOCUMENT_VERDICT_JUDGE.to_owned(),
            opened_at: NOW.to_owned(),
            kind: LoroWindowKind::Read,
        },
    )
    .unwrap();
}

pub(in crate::sync) fn open_win(
    db: &mut impl StoragePort,
    lid: &str,
    s: LoroReadWindowScope<'_>,
    kind: LoroWindowKind,
    uids: &[String],
) -> bool {
    open_loro_window(
        db,
        crate::sync::documents::document_loro_isolation::LoroDocScope::new(
            APP,
            lid,
            crate::sync::ids::DocumentId::new(DOC_ID),
        ),
        s,
        kind,
        uids,
        DOCUMENT_VERDICT_JUDGE,
        NOW,
    )
    .unwrap()
}

pub(in crate::sync) fn iso_limit(db: &mut impl StoragePort, lid: &str) -> Option<u32> {
    read_isolating_page_limit(db, APP, lid, DOC_ID).unwrap()
}

struct PullCtx {
    _dir: TempTestDir,
    db: NativeSqliteConnection,
    rng: TestRng,
    pub_k: Vec<u8>,
    priv_k: Vec<u8>,
    dek: [u8; 32],
    deks: crate::sync::projections_logs::RecoveredDocumentDeks,
    writer_keys: crate::sync::document_sync_wire::WriterKeyMap,
    doc_auths: tearleads_core::canonical::StringMap<
        crate::sync::document_sync_wire::DocumentWriteAuthorizationEvidence,
    >,
}

impl PullCtx {
    fn open(name: &str, seed: u8, dek: [u8; 32]) -> Self {
        let dir = TempTestDir::new(name);
        let db = open_chacha_db(&dir, "loro.db", seed);
        let (pub_k, priv_k) = ml_dsa87_keygen(&[seed.wrapping_add(0x10); 32]).unwrap();
        let writer_keys = make_writer_keys("writer-1", "dev-1", pub_k.clone());
        let doc_auths = make_doc_auths(DOC_ID, ORG_ID, "writer-1", "write");
        Self {
            _dir: dir,
            db,
            rng: TestRng(seed),
            pub_k,
            priv_k,
            dek,
            deks: make_single_dek(dek),
            writer_keys,
            doc_auths,
        }
    }

    fn enc(&mut self, id: &str, bytes: &[u8]) -> DocumentSyncUpdateWire {
        build_encrypted_wire_update(
            &mut self.rng,
            DOC_ID,
            ORG_ID,
            id,
            1,
            &self.dek,
            bytes,
            &self.pub_k,
            &self.priv_k,
            false,
        )
    }

    fn apply(
        &mut self,
        crypto: &impl BulkCryptoPort,
        page: &DocumentSyncResponseWire,
        first: bool,
        win: (&str, &str),
        override_deks: Option<&crate::sync::projections_logs::RecoveredDocumentDeks>,
    ) -> Result<
        crate::sync::documents::document_sync_types::AppliedPullPageOutcome,
        crate::sync::SyncError,
    > {
        let deks = override_deks.unwrap_or(&self.deks);
        let mut inp = make_apply_input(
            LOCAL_ID,
            deks,
            &self.writer_keys,
            &self.doc_auths,
            None,
            NOW,
        );
        inp.is_first_page = first;
        judge_and_apply_pulled_document_page_in_window(
            &mut self.db,
            crypto,
            page,
            &inp,
            Some(scope(win.0, win.1)),
        )
    }
}

#[test]
fn multi_update_crash_isolates_and_single_update_crashes_converge_to_final_void() {
    let mut ctx = PullCtx::open("loro-iso-full", 0x61, [0x44_u8; 32]);
    let crypto = PureRustBulkCrypto;
    let [b1, b3] = make_sequential_note_updates(&["alpha", "alpha beta"])
        .try_into()
        .unwrap();
    let killer_bytes = make_valid_note_update_bytes();
    let (u1, u2, u3) = (
        ctx.enc(U1_ID, &b1),
        ctx.enc(U2_ID, &killer_bytes),
        ctx.enc(U3_ID, &b3),
    );

    // Lifetime 1: pulls [u1, u2, u3] and aborts mid-import on u2.
    let batch = make_page(
        vec![u1.clone(), u2.clone(), u3.clone()],
        false,
        3,
        Some(U3_ID),
    );
    let crash_l1 = catch_unwind(AssertUnwindSafe(|| {
        let abort = AbortOnNthOpenCrypto::abort_on(2);
        let _ = ctx.apply(&abort, &batch, true, ("life-1", "w-1"), None);
    }));
    assert!(crash_l1.is_err());
    let orphaned = list_foreign_loro_windows(&mut ctx.db, APP, LOCAL_ID, "life-2").unwrap();
    assert_eq!(orphaned.len(), 1);
    assert!(!orphaned[0].counts);

    // Lifetime 2: claims multi-update orphan -> isolates (NEVER counts u1!).
    let claimed = claim_for(&mut ctx.db, LOCAL_ID, "life-2");
    assert_eq!(claimed.isolated_windows, 1);
    assert_eq!(claimed.counted_attempts, Vec::new());
    assert_eq!(
        list_recorded_import_voids(&mut ctx.db, APP, LOCAL_ID, DOCUMENT_VERDICT_JUDGE).unwrap(),
        Vec::new()
    );
    assert_eq!(iso_limit(&mut ctx.db, LOCAL_ID), Some(1));

    // Lifetime 2 Page 1 ([u1]): succeeds cleanly, narrows isolation to [u2, u3].
    let p1 = make_page(vec![u1], true, 1, None);
    let out1 = ctx
        .apply(&crypto, &p1, true, ("life-2", "w-1"), None)
        .unwrap();
    assert_eq!(out1.accepted_update_ids, vec![U1_ID]);
    assert!(!has_open_loro_window_for_lifetime(&mut ctx.db, "life-2").unwrap());
    assert_eq!(iso_limit(&mut ctx.db, LOCAL_ID), Some(1));

    // Lifetimes 2, 3, 4 each pull [u2] alone and crash (3 distinct lifetimes).
    let killer_page = make_page(vec![u2], true, 2, None);
    for (life_idx, life_id) in [(1_i64, "life-2"), (2, "life-3"), (3, "life-4")] {
        let crashed = catch_unwind(AssertUnwindSafe(|| {
            let abort = AbortOnNthOpenCrypto::abort_on(1);
            let _ = ctx.apply(&abort, &killer_page, life_idx > 1, (life_id, "w-2"), None);
        }));
        assert!(crashed.is_err());
        let claim = claim_for(&mut ctx.db, LOCAL_ID, &format!("life-{}", life_idx + 2));
        assert_eq!(claim.counted_attempts, vec![(U2_ID.to_owned(), life_idx)]);
        let finals =
            list_final_void_update_ids(&mut ctx.db, DOC_ID, DOCUMENT_VERDICT_JUDGE).unwrap();
        assert_eq!(
            finals.len(),
            usize::from(life_idx >= MAX_LORO_RUNTIME_ATTEMPTS)
        );
    }

    // Lifetime 5: u2 is now a final void, so AbortOnNthOpenCrypto(1) is NEVER called!
    let abort_if_touched = AbortOnNthOpenCrypto::abort_on(1);
    let out_skip = ctx
        .apply(
            &abort_if_touched,
            &killer_page,
            true,
            ("life-5", "w-1"),
            None,
        )
        .unwrap();
    assert_eq!(out_skip.voided_update_ids, vec![U2_ID]);
    assert_eq!(
        abort_if_touched.opens.get(),
        0,
        "final void must skip decode/Loro"
    );
    assert_eq!(iso_limit(&mut ctx.db, LOCAL_ID), Some(1));

    // Lifetime 5 Page 2 ([u3]): imports cleanly, clears isolation, advances cursor.
    let p2 = make_page(vec![u3], false, 3, Some(U3_ID));
    let out_final = ctx
        .apply(&crypto, &p2, false, ("life-5", "w-2"), None)
        .unwrap();
    assert_eq!(out_final.accepted_update_ids, vec![U3_ID]);
    assert_eq!(iso_limit(&mut ctx.db, LOCAL_ID), None);
    assert!(!has_open_loro_window_for_lifetime(&mut ctx.db, "life-5").unwrap());
    let prog = get_document_sync_progress(&mut ctx.db, APP, LOCAL_ID)
        .unwrap()
        .unwrap();
    assert_eq!(prog.through_update_id.as_deref(), Some(U3_ID));
    let recon = reconstruct_document_from_storage(&mut ctx.db, APP, LOCAL_ID, 999).unwrap();
    assert_eq!(read_document_history_view(&recon.doc).text, "alpha beta");
}

#[test]
fn clean_read_clears_runtime_attempts_and_handled_error_closes_window() {
    let mut ctx = PullCtx::open("loro-iso-clean", 0x62, [0x55_u8; 32]);
    let crypto = PureRustBulkCrypto;
    let valid_bytes = make_valid_note_update_bytes();
    let u1 = ctx.enc(UCLEAN_ID, &valid_bytes);
    let page = make_page(vec![u1], false, 1, Some(UCLEAN_ID));

    for expected in [1_i64, 2] {
        assert_eq!(
            record_attempt(&mut ctx.db, LOCAL_ID, UCLEAN_ID),
            Some(expected)
        );
    }

    let wrong_deks = make_single_dek([0xaa_u8; 32]);
    assert!(
        ctx.apply(&crypto, &page, true, ("life-err", "w-1"), Some(&wrong_deks))
            .is_err()
    );
    assert!(!has_open_loro_window_for_lifetime(&mut ctx.db, "life-err").unwrap());

    let out = ctx
        .apply(&crypto, &page, true, ("life-ok", "w-1"), None)
        .unwrap();
    assert_eq!(out.accepted_update_ids, vec![UCLEAN_ID]);
    assert_eq!(
        list_recorded_import_voids(&mut ctx.db, APP, LOCAL_ID, DOCUMENT_VERDICT_JUDGE).unwrap(),
        Vec::new()
    );
    assert_eq!(record_attempt(&mut ctx.db, LOCAL_ID, UCLEAN_ID), Some(1));
}
