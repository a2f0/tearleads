//! Server-side API parity tests for ML-DSA-87 auth challenge verification,
//! `WriteHeader` signatures/hashes/epochs, and container/key access checks.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort as _, HttpRequest};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_engine::sync::crypto::sign_auth_challenge;

use crate::device_crypto::DeviceIdentityKeys;
use crate::rng::{SimClock, SimRng};
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_types::SimServer;
use crate::{SIM_CONTAINER_ID, SIM_DOC_ID, SimAction, SimCluster, SimError};

pub(crate) fn send_json(
    http: &mut SimHttpPort,
    path: &str,
    bearer: Option<&str>,
    body: &Value,
) -> (u16, Value) {
    let headers = bearer
        .map(|tok| {
            vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {tok}"),
            }]
        })
        .unwrap_or_default();
    let resp = http
        .send(&HttpRequest {
            method: HttpMethod::Post,
            url: format!("{SIM_API_ORIGIN}{path}"),
            headers,
            body: body.to_string().into_bytes(),
        })
        .unwrap();
    (resp.status, serde_json::from_slice(&resp.body).unwrap())
}

fn flip_first_base64_byte(b64: &str) -> String {
    let mut raw = decode_canonical_base64(b64).expect("canonical base64");
    raw[0] ^= 0xff;
    encode_canonical_base64(&raw)
}

fn sign_challenge(
    http: &mut SimHttpPort,
    id: &DeviceIdentityKeys,
    rng: &mut SimRng,
) -> Result<String, SimError> {
    let (status, body) = send_json(
        http,
        "/auth/challenge",
        None,
        &json!({ "fingerprint": id.signing_fingerprint }),
    );
    assert_eq!(status, 200);
    let challenge = body["challenge"].as_str().unwrap();
    Ok(sign_auth_challenge(
        SIM_API_ORIGIN,
        challenge,
        &id.signing_fingerprint,
        &id.signing_secret_key,
        rng,
    )?)
}

#[test]
fn auth_verify_enforces_real_ml_dsa87_challenge_and_rejects_tampering() -> Result<(), SimError> {
    let mut rng = SimRng::new(0x5E1F_0001);
    let alice =
        DeviceIdentityKeys::generate(&mut rng, "user-alice".to_owned(), "dev-a".to_owned())?;
    let mallory =
        DeviceIdentityKeys::generate(&mut rng, "user-mallory".to_owned(), "dev-m".to_owned())?;

    let server = Arc::new(Mutex::new(SimServer::default()));
    let _ = server
        .lock()
        .unwrap()
        .register_signing_key(&alice.user_id, &alice.signing_public_key);
    let mut http = SimHttpPort::new(
        "dev-a".to_owned(),
        Arc::clone(&server),
        SimClock::new_root(10),
    );
    let verify = |http: &mut SimHttpPort, fp: &str, sig: &str| {
        send_json(
            http,
            "/auth/verify",
            None,
            &json!({ "fingerprint": fp, "signature": sig }),
        )
    };

    // 1. Valid challenge + ML-DSA-87 signature succeeds.
    let valid_sig = sign_challenge(&mut http, &alice, &mut rng)?;
    let (status, verified) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, &verified["authenticated"], &verified["userId"]),
        (200, &json!(true), &json!("user-alice"))
    );

    // 2. Replaying the consumed challenge fails with plain 401 (no code).
    let (status, replay) = verify(&mut http, &alice.signing_fingerprint, &valid_sig);
    assert_eq!(
        (status, &replay["authenticated"], replay.get("code")),
        (401, &json!(false), None)
    );

    // 3. Bit-flipped ML-DSA-87 signature fails with plain 401 (no code).
    let sig2 = sign_challenge(&mut http, &alice, &mut rng)?;
    let bad_sig = flip_first_base64_byte(&sig2);
    let (status, tampered) = verify(&mut http, &alice.signing_fingerprint, &bad_sig);
    assert_eq!(
        (status, &tampered["authenticated"], tampered.get("code")),
        (401, &json!(false), None)
    );

    // 4. Unregistered signing key returns 404 (matching routes/auth/verify.ts).
    let mallory_sig = sign_challenge(&mut http, &mallory, &mut rng)?;
    let unknown_expected = (
        404,
        json!({ "authenticated": false, "error": "Unknown fingerprint" }),
    );
    assert_eq!(
        verify(&mut http, &mallory.signing_fingerprint, &mallory_sig),
        unknown_expected
    );

    // 5. Revoking Alice's key immediately returns 404 Unknown fingerprint.
    server
        .lock()
        .unwrap()
        .revoke_signing_key(&alice.signing_fingerprint);
    let sig4 = sign_challenge(&mut http, &alice, &mut rng)?;
    assert_eq!(
        verify(&mut http, &alice.signing_fingerprint, &sig4),
        unknown_expected
    );
    assert_eq!(server.lock().unwrap().audit.auth_signature_rejections, 4);
    Ok(())
}

struct SeededWrite {
    cluster: SimCluster,
    http: SimHttpPort,
    sync_path: String,
    update: Value,
    dev0_token: String,
    dev1_token: String,
    dev0_fp: String,
}

fn seed_genuine_write(seed: u64) -> Result<SeededWrite, SimError> {
    let mut cluster = SimCluster::new(seed, 2)?;
    cluster.bootstrap_all()?;
    for action in [
        SimAction::EditDocument {
            dev_idx: 0,
            doc_id: SIM_DOC_ID.to_owned(),
            token: "genuine-write".to_owned(),
        },
        SimAction::StepDevice { dev_idx: 0 },
    ] {
        cluster.apply_action(action)?;
    }
    let (update, dev0_token, dev1_token, dev0_fp) = {
        let srv = cluster.server.lock().unwrap();
        assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
        let upd = srv.documents[SIM_DOC_ID].updates[0].wire_json.clone();
        let tok_for = |uid: &str| {
            srv.sessions
                .iter()
                .find(|&(_, owner)| owner == uid)
                .map(|(tok, _)| tok.clone())
                .unwrap()
        };
        let fp = upd["writeHeader"]["writerKeyFingerprint"]
            .as_str()
            .unwrap()
            .to_owned();
        (upd, tok_for("user-sim-1"), tok_for("user-sim-2"), fp)
    };
    let http = SimHttpPort::new(
        "dev-sim-1".to_owned(),
        Arc::clone(&cluster.server),
        SimClock::new_root(100),
    );
    Ok(SeededWrite {
        cluster,
        http,
        sync_path: format!("/documents/{SIM_DOC_ID}/sync"),
        update,
        dev0_token,
        dev1_token,
        dev0_fp,
    })
}

#[test]
fn document_sync_rejects_tampered_headers_payloads_and_epochs() -> Result<(), SimError> {
    let mut seeded = seed_genuine_write(0x5E1F_0002)?;

    let mut bad_sig = seeded.update.clone();
    bad_sig["writeHeader"]["signature"] = Value::String(flip_first_base64_byte(
        bad_sig["writeHeader"]["signature"].as_str().unwrap(),
    ));
    let mut bad_ct = seeded.update.clone();
    bad_ct["encryptedData"] = json!("{\"tampered\":true}");
    let mut missing_ct = seeded.update.clone();
    missing_ct.as_object_mut().unwrap().remove("encryptedData");
    let mut bad_meta = seeded.update.clone();
    bad_meta["plaintextHash"] = json!("0".repeat(64));

    for (tok, body) in [
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_sig] })),
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_ct] })),
        (
            &seeded.dev0_token,
            json!({ "outgoingUpdates": [missing_ct] }),
        ),
        (&seeded.dev0_token, json!({ "outgoingUpdates": [bad_meta] })),
        (
            &seeded.dev0_token,
            json!({ "contentKeyEpoch": 2, "outgoingUpdates": [seeded.update] }),
        ),
        (
            &seeded.dev1_token,
            json!({ "outgoingUpdates": [seeded.update] }),
        ),
    ] {
        assert_eq!(
            send_json(&mut seeded.http, &seeded.sync_path, Some(tok), &body).0,
            400
        );
    }

    let srv = seeded.cluster.server.lock().unwrap();
    assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
    assert_eq!(srv.audit.write_header_rejections, 6);
    Ok(())
}

#[test]
fn document_sync_returns_403_for_revoked_writer_key_or_container_grant() -> Result<(), SimError> {
    let mut seeded = seed_genuine_write(0x5E1F_0003)?;
    let body = json!({ "outgoingUpdates": [seeded.update] });

    // 1. Revoked container write grant with an active key -> 403 from container access guard.
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .revoke_container_write(SIM_CONTAINER_ID, "user-sim-1");
    let (status, resp) = send_json(
        &mut seeded.http,
        &seeded.sync_path,
        Some(&seeded.dev0_token),
        &body,
    );
    assert_eq!(
        (status, resp["code"].as_str(), resp["error"].as_str()),
        (
            403,
            Some("forbidden"),
            Some("user lacks write access to document")
        )
    );

    // Restoring the grant makes the identical idempotent retry pass (proving only the grant blocked it).
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .grant_container_write(SIM_CONTAINER_ID, "user-sim-1");
    assert_eq!(
        send_json(
            &mut seeded.http,
            &seeded.sync_path,
            Some(&seeded.dev0_token),
            &body,
        )
        .0,
        200
    );

    // 2. Revoked writer signing key with an active grant -> 403 Forbidden (signerPublicKey.ts:218).
    seeded
        .cluster
        .server
        .lock()
        .unwrap()
        .revoke_signing_key(&seeded.dev0_fp);
    let (status, resp) = send_json(
        &mut seeded.http,
        &seeded.sync_path,
        Some(&seeded.dev0_token),
        &body,
    );
    assert_eq!(
        (status, resp["code"].as_str(), resp["error"].as_str()),
        (403, Some("forbidden"), Some("Forbidden"))
    );

    let srv = seeded.cluster.server.lock().unwrap();
    assert_eq!(srv.documents[SIM_DOC_ID].updates.len(), 1);
    assert_eq!(srv.audit.write_access_denials, 1);
    assert_eq!(srv.audit.write_header_rejections, 1);
    Ok(())
}

#[test]
fn relink_versus_concurrent_container_rekey_retries_on_document_sync_state_stale()
-> Result<(), SimError> {
    use crate::AppWorld;
    use crate::app_mutation_tests::{BOB_LAPTOP, enrolled_mutation_author, send_post_json};
    use crate::app_scenario_fixture::{LAPTOP, PHONE};

    let mut world = AppWorld::new(0xB100_0010, &[LAPTOP, PHONE])?;
    let root_id = world.root_folder_id()?;
    let bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;

    let alpha = world.device(LAPTOP)?.create_folder(&root_id, "Alpha")?;
    let beta = world.device(LAPTOP)?.create_folder(&root_id, "Beta")?;
    world.settle()?;
    let note_local = world.device(LAPTOP)?.create_note(&alpha, "Race\nbody")?;
    world.settle()?;
    let doc_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("note created");

    // Hold LAPTOP's /link while PHONE concurrently shares `beta`, advancing `beta`'s manifest head.
    world.device(LAPTOP)?.hold_http_matching("/link");
    world
        .device(LAPTOP)?
        .move_document(&note_local, &alpha, &beta)?;
    for _ in 0..32 {
        if !world.device(LAPTOP)?.held_http_bodies().is_empty() {
            break;
        }
        if !world.deliver_one_step(LAPTOP)? {
            break;
        }
    }
    let held_link = world
        .device(LAPTOP)?
        .held_http_bodies()
        .into_iter()
        .next()
        .expect("held /link body");
    world.device(PHONE)?.share_folder(&beta, &bob_uid, "read")?;
    world.settle()?;

    // Direct replay of the held /link body must return 409 `document_sync_state_stale`
    // (`currentContainerPaths.ts:158-159`), and missing container on POST /documents must
    // return 409 `container_unavailable` (NOT 404 wipe signal, `documents/mutations/errors.ts:129-143`).
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let mut http = SimHttpPort::new(
        "probe".to_owned(),
        Arc::clone(&world.server),
        SimClock::new_root(700),
    );
    let (st_stale, resp_stale) = send_post_json(
        &mut http,
        &format!("/documents/{doc_id}/link"),
        &alice_tok,
        &held_link,
    );
    assert_eq!(st_stale, 409);
    assert_eq!(resp_stale["code"], "document_sync_state_stale");

    let author = enrolled_mutation_author(&mut world, LAPTOP, &org_id)?;
    let missing_body = json!({
        "blobRewraps": [],
        "containerId": "00000000-0000-4000-8000-000000000888",
        "containerManifestHash": "a".repeat(64),
        "eventType": "document.link",
    });
    let (miss_ev, _) = crate::app_authz_parity_tests::sign_test_event(
        &mut world.rng,
        &author,
        (
            "document",
            "00000000-0000-4000-8000-000000000889",
            "document.link",
            None,
            &[],
            "00000000-0000-4000-8000-000000000890",
        ),
        &missing_body,
    );
    let (st_miss, resp_miss) = send_post_json(
        &mut http,
        "/documents",
        &alice_tok,
        &json!({ "body": missing_body, "event": miss_ev }),
    );
    assert_eq!(st_miss, 409);
    assert_eq!(resp_miss["code"], "container_unavailable");

    // Now release LAPTOP's held /link: it hits 409 document_sync_state_stale, refreshes `beta`,
    // retries, and completes moving `doc_id` from `alpha` to `beta` cleanly!
    let retry_mark = world.mark_requests()?;
    world.device(LAPTOP)?.clear_http_holds();
    let _ = world.device(LAPTOP)?.release_held_http();
    world.settle()?;
    let reqs = world.server()?.requests.since(retry_mark, LAPTOP);
    assert!(reqs.iter().any(|r| {
        r.route == "POST /documents/:documentId/link"
            && matches!(r.outcome, crate::SimRequestOutcome::Answered(409))
    }));
    assert_eq!(
        world.server()?.documents[&doc_id].linked_container_ids,
        vec![beta]
    );
    Ok(())
}

pub(crate) fn assert_duplicate_slot_and_non_rotation_rekeys(
    world: &mut crate::AppWorld,
    http: &mut SimHttpPort,
    author: &tearleads_engine::sync::mutations::ContainerMutationAuthor,
    tokens: (&str, &str),
    ids: (&str, &str),
    grants_and_heads: (&Value, &Value),
) -> Result<(), SimError> {
    use crate::app_mutation_tests::{BOB_LAPTOP, enrolled_mutation_author, send_post_json};
    use crate::app_org_read_model_tests::signed_metadata_root_create_body;

    let (alice_tok, bob_tok) = tokens;
    let (cid, derived_slot) = ids;
    let (reserved_grants, principal_heads) = grants_and_heads;
    let create_path = "/containers/with-metadata-document";

    // Duplicate (organizationId, systemSlot) for admin -> uncoded 409 { systemSlotTaken: true }.
    let req_dup = signed_metadata_root_create_body(
        world,
        author,
        "00000000-0000-4000-8000-000000000119",
        "00000000-0000-4000-8000-000000000118",
        derived_slot,
        reserved_grants,
        principal_heads,
    );
    let (st_dup, resp_dup) = send_post_json(http, create_path, alice_tok, &req_dup);
    assert_eq!(st_dup, 409);
    assert_eq!(resp_dup["systemSlotTaken"], true);
    assert!(resp_dup.get("code").is_none());

    // Non-admin Bob targeting the same taken slot gets 403 (auth runs BEFORE slot conflict).
    let bob_author = enrolled_mutation_author(world, BOB_LAPTOP, &author.organization_id)?;
    let req_bob_dup = signed_metadata_root_create_body(
        world,
        &bob_author,
        "00000000-0000-4000-8000-000000000125",
        "00000000-0000-4000-8000-000000000126",
        derived_slot,
        reserved_grants,
        principal_heads,
    );
    let (st_bd, resp_bd) = send_post_json(http, create_path, bob_tok, &req_bob_dup);
    assert_eq!(st_bd, 403);
    assert!(resp_bd.get("systemSlotTaken").is_none());

    // Non-rotation (/share) carrying non-empty containerRekeys -> 400 (`mutations/index.ts:146-148`).
    assert_eq!(
        send_post_json(
            http,
            &format!("/containers/{cid}/share"),
            alice_tok,
            &json!({ "containerRekeys": [{}] }),
        )
        .0,
        400
    );
    Ok(())
}
