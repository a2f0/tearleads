//! Security regression tests for in-flight peer warmup races when a verified
//! identity link supersedes an org-scoped observed pin before a 404 (`NoChain`).

use tearleads_client::ports::HttpResponse;
use tearleads_client::repos::identity_pins::{
    IdentityPinProvenance, TrustedUserIdentityPin, upsert_org_observed_identity_pin,
    upsert_trusted_user_identity_pin,
};
use tearleads_core::canonical::StringSet;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::executor_peer_warmup::PeerChainWarmupStep;
use crate::sync::executor_trust::NoopRng;
use crate::sync::held_people_fixtures::Person;
use crate::sync::projections_wire::HeldProjectionCitations;
use crate::sync::step_http::{ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress};

use super::*;

const ORG_EVIL: &str = "org-evil";

fn pin_of(person: &Person, provenance: IdentityPinProvenance) -> TrustedUserIdentityPin {
    TrustedUserIdentityPin {
        identity_trust_domain: ORIGIN.to_owned(),
        user_id: person.id().to_owned(),
        format_version: 1,
        signing_suite: "ML-DSA-87".to_owned(),
        signing_public_key: encode_canonical_base64(&person.who.root_sign_pk),
        signing_key_fingerprint: hex_lower(&sha256_bytes(&person.who.root_sign_pk)),
        encapsulation_suite: "ML-KEM-1024".to_owned(),
        encapsulation_public_key: encode_canonical_base64(&person.who.root_rec_pk),
        encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&person.who.root_rec_pk)),
        provenance,
        first_seen_at: SIGNED_AT.to_owned(),
    }
}

fn step_warmup(
    step: &mut PeerChainWarmupStep,
    here: &mut Here,
    attempted: &mut StringSet,
    incoming: Option<HttpResponse>,
) -> Result<SyncStepProgress<()>, SyncError> {
    let mut held = HeldProjectionCitations::default();
    let mut rng = NoopRng;
    let mut deps: StepRuntimeDeps<
        '_,
        ConcreteStepPorts<tearleads_sqlite::NativeSqliteConnection, PureRustBulkCrypto, NoopRng>,
    > = StepRuntimeDeps {
        exec: &mut here.lane,
        storage: &mut here.org.storage,
        blob_store: None,
        crypto: &PureRustBulkCrypto,
        rng: &mut rng,
        held_citations: &mut held,
        editing_sessions: None,
        env: StepHttpEnv {
            api_origin: ORIGIN,
            bearer_token: Some("test-token"),
            now_ms: 1_770_000_000_000,
            now_iso: SIGNED_AT,
        },
    };
    step.step(&mut deps, incoming.map(Ok), attempted)
}

fn not_found_response() -> HttpResponse {
    HttpResponse {
        status: 404,
        headers: Vec::new(),
        body: br#"{"error":"not_found"}"#.to_vec(),
    }
}

fn setup_observed_dana(observed_as_fake: bool) -> (Person, Person, Here) {
    let [real_dana, fake_dana] = two_danas(ORG_EVIL);
    let mut here = Here::new();
    let observed = if observed_as_fake {
        &fake_dana
    } else {
        &real_dana
    };
    let obs = pin_of(observed, IdentityPinProvenance::Observed);
    upsert_org_observed_identity_pin(&mut here.org.storage, ORG_EVIL, &obs).unwrap();
    (real_dana, fake_dana, here)
}

fn begin_org_warmup(dana_id: &str) -> (StringSet, PeerChainWarmupStep) {
    let attempted = StringSet::new();
    let step = PeerChainWarmupStep::of_all_in(Some(ORG_EVIL), vec![dana_id.to_owned()], &attempted);
    (attempted, step)
}

fn promote_link_pin(here: &mut Here, person: &Person, clear_observed: bool) {
    let link = pin_of(person, IdentityPinProvenance::Link);
    upsert_trusted_user_identity_pin(&mut here.org.storage, &link).unwrap();
    if clear_observed {
        here.lane
            .clear_superseded_observed_user(person.id(), &link.signing_key_fingerprint);
    }
}

/// Regression: if an org-observed device-chain fetch is in flight and the user
/// verifies a conflicting `Link` pin before the server returns 404 (`NoChain`),
/// the warmup step must refuse instead of re-registering the superseded false
/// root signer into `org_user_trust`.
#[test]
fn link_verified_before_no_chain_404_does_not_restore_superseded_org_signer() {
    let (real_dana, fake_dana, mut here) = setup_observed_dana(true);
    let dana_id = real_dana.id().to_owned();
    let fake_fp = hex_lower(&sha256_bytes(&fake_dana.who.root_sign_pk));

    let (mut attempted, mut step) = begin_org_warmup(&dana_id);
    let first = step_warmup(&mut step, &mut here, &mut attempted, None).unwrap();
    assert!(
        matches!(first, SyncStepProgress::NeedHttp(ref req) if req.url.contains("/auth/device-states/")),
        "expected device-states request, got {first:?}"
    );

    // Interleave: user verifies Real Dana's identity link while the HTTP read is in flight.
    promote_link_pin(&mut here, &real_dana, true);

    let after_404 = step_warmup(
        &mut step,
        &mut here,
        &mut attempted,
        Some(not_found_response()),
    );
    assert!(
        matches!(
            after_404,
            Err(SyncError::Repo(
                tearleads_client::repos::RepoError::EquivocationDetected(_)
            ))
        ),
        "expected EquivocationDetected when pin changed before 404, got {after_404:?}"
    );
    assert!(
        !here
            .lane
            .signers_for_org(Some(ORG_EVIL))
            .iter()
            .any(|(id, _)| id.writer_user_id == dana_id && id.writer_key_fingerprint == fake_fp),
        "superseded false root key must not be re-registered into org_user_trust on 404"
    );
}

/// When an in-flight org-observed device-chain read is upgraded to a matching
/// global `Link` pin before 404 (`NoChain`), the root signer is registered
/// under the fresh global scope instead of the stale org scope.
#[test]
fn honest_link_upgrade_before_no_chain_404_registers_globally() {
    let (real_dana, _, mut here) = setup_observed_dana(false);
    let dana_id = real_dana.id().to_owned();
    let real_fp = hex_lower(&sha256_bytes(&real_dana.who.root_sign_pk));

    let (mut attempted, mut step) = begin_org_warmup(&dana_id);
    let first = step_warmup(&mut step, &mut here, &mut attempted, None).unwrap();
    assert!(matches!(first, SyncStepProgress::NeedHttp(_)));

    promote_link_pin(&mut here, &real_dana, true);

    let after_404 = step_warmup(
        &mut step,
        &mut here,
        &mut attempted,
        Some(not_found_response()),
    );
    assert!(
        matches!(after_404, Ok(SyncStepProgress::Done(()))),
        "{after_404:?}"
    );
    assert!(
        here.lane
            .signers_for_org(None)
            .iter()
            .any(|(id, _)| id.writer_user_id == dana_id && id.writer_key_fingerprint == real_fp),
        "upgraded matching pin must register root signer globally"
    );
}

fn drive_warmup_with_person(here: &mut Here, person: &Person) -> Result<(), SyncError> {
    let (mut attempted, mut step) = begin_org_warmup(person.id());
    let mut incoming = None;
    while let SyncStepProgress::NeedHttp(req) =
        step_warmup(&mut step, here, &mut attempted, incoming.take())?
    {
        incoming = Some(
            person
                .introduce(&req)
                .expect("fixture must answer device-states request"),
        );
    }
    Ok(())
}

/// Regression (`shareAfterGroupShare.test.ts`): once a user's device chain is
/// cached under `org_user_trust` and their pin is later upgraded to a global
/// `Link` pin in `trusted_user_identity_pins`, warming that user again must not
/// reuse the org-scoped `starting_chain` for an incremental global registration.
#[test]
fn link_upgrade_after_org_observed_chain_syncs_globally_from_genesis() {
    let (real_dana, _, mut here) = setup_observed_dana(false);
    let dana_id = real_dana.id().to_owned();

    drive_warmup_with_person(&mut here, &real_dana).unwrap();
    assert!(
        here.lane
            .trusted_user_chain_for_org(Some(ORG_EVIL), &dana_id)
            .is_some()
    );
    assert!(
        here.lane
            .trusted_user_chain_for_org(None, &dana_id)
            .is_none()
    );

    // Promote to global pin without first clearing org_user_trust.
    promote_link_pin(&mut here, &real_dana, false);

    drive_warmup_with_person(&mut here, &real_dana)
        .expect("upgraded global pin must resync from genesis instead of crashing incrementally");
    assert!(
        here.lane
            .trusted_user_chain_for_org(None, &dana_id)
            .is_some(),
        "upgraded pin must populate global trusted_user_chains"
    );
}

/// Regression: if a user's pin upgrades from org-observed to global while an
/// incremental org-scoped device-chain sync is already in flight, the step must
/// drop the org-scoped `starting_chain` and restart from genesis for global scope.
#[test]
fn midflight_link_upgrade_during_org_observed_incremental_sync_restarts_from_genesis() {
    let (real_dana, _, mut here) = setup_observed_dana(false);
    let dana_id = real_dana.id().to_owned();
    drive_warmup_with_person(&mut here, &real_dana).unwrap();

    let (mut attempted, mut step) = begin_org_warmup(&dana_id);
    let SyncStepProgress::NeedHttp(first_req) =
        step_warmup(&mut step, &mut here, &mut attempted, None).unwrap()
    else {
        panic!("expected incremental device-states request");
    };
    assert!(
        first_req.url.contains("afterVersion="),
        "first request should be incremental from org-observed chain: {}",
        first_req.url
    );

    // Interleave: upgrade to global pin while the incremental request is in flight.
    promote_link_pin(&mut here, &real_dana, false);

    let mut incoming = Some(real_dana.introduce(&first_req).unwrap());
    while let SyncStepProgress::NeedHttp(req) =
        step_warmup(&mut step, &mut here, &mut attempted, incoming.take())
            .expect("mid-flight pin scope upgrade must restart from genesis")
    {
        incoming = Some(real_dana.introduce(&req).unwrap());
    }
    assert!(
        here.lane
            .trusted_user_chain_for_org(None, &dana_id)
            .is_some(),
        "mid-flight upgraded pin must populate global trusted_user_chains"
    );
}
