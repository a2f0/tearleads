//! End-to-end client-initiated create/move/relink and server `AccessEvent`
//! verification tests on [`AppWorld`].

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{HttpHeader, HttpMethod, HttpPort as _, HttpRequest};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_proto::engine::v1 as pb;

use crate::AppWorld;
use crate::app_scenario_fixture::{LAPTOP, PHONE};
use crate::error::SimError;
use crate::rng::SimClock;
use crate::server_http::{SIM_API_ORIGIN, SimHttpPort};
use crate::server_refusals::whole_body;

pub(crate) const BOB_LAPTOP: &str = "bob-laptop";

pub(crate) fn folder_names(world: &mut AppWorld, device: &str) -> Vec<String> {
    let mut names: Vec<String> = world
        .device(device)
        .unwrap()
        .slice(pb::ExplorerSliceParams::default())
        .unwrap()
        .state
        .containers
        .into_iter()
        .map(|c| c.display_name.unwrap_or_default())
        .collect();
    names.sort();
    names
}

pub(crate) fn note_text(world: &mut AppWorld, device: &str, local_id: &str) -> String {
    world
        .device(device)
        .unwrap()
        .slice(pb::DocumentSessionSliceParams {
            local_id: Some(local_id.to_owned()),
        })
        .unwrap()
        .state
        .document
        .as_ref()
        .expect("document loaded")
        .text
        .clone()
}

fn list_doc_ids_in_folder(world: &mut AppWorld, device: &str, folder_id: &str) -> Vec<String> {
    world
        .device(device)
        .unwrap()
        .call::<_, pb::ListDocumentsResponse>(
            "tearleads.engine.v1.EngineDocumentService/ListDocuments",
            &pb::ListDocumentsRequest {
                container_id: folder_id.to_owned(),
            },
        )
        .unwrap()
        .documents
        .into_iter()
        .map(|d| d.local_id.clone())
        .collect()
}

pub(crate) fn send_json_request(
    http: &mut SimHttpPort,
    method: HttpMethod,
    path: &str,
    bearer: &str,
    body: Option<&Value>,
) -> (u16, Value) {
    let resp = http
        .send(&HttpRequest {
            method,
            url: format!("{SIM_API_ORIGIN}{path}"),
            headers: vec![HttpHeader {
                name: "Authorization".to_owned(),
                value: format!("Bearer {bearer}"),
            }],
            body: body.map_or_else(Vec::new, |b| whole_body(path, b).to_string().into_bytes()),
        })
        .unwrap();
    (resp.status, serde_json::from_slice(&resp.body).unwrap())
}

/// A client that belongs to no device, for requests that the app would not send.
pub(crate) fn probe_http(world: &AppWorld, clock_ms: u64) -> SimHttpPort {
    SimHttpPort::new(
        "probe".to_owned(),
        Arc::clone(&world.server),
        SimClock::new_root(clock_ms),
    )
}

pub(crate) fn send_post_json(
    http: &mut SimHttpPort,
    path: &str,
    bearer: &str,
    body: &Value,
) -> (u16, Value) {
    send_json_request(http, HttpMethod::Post, path, bearer, Some(body))
}

#[test]
fn client_initiated_create_move_and_relink_sync_across_devices() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0001, &[LAPTOP, PHONE])?;
    let root_id = world.root_folder_id()?;
    world.start_all()?;

    // 1. Client-initiated folder + nested subfolder + note creation via real RPCs.
    let alpha = world.device(LAPTOP)?.create_folder(&root_id, "Alpha")?;
    let beta = world.device(LAPTOP)?.create_folder(&root_id, "Beta")?;
    world.settle()?;
    let nested = world.device(LAPTOP)?.create_folder(&alpha, "Nested")?;
    let note_local = world
        .device(LAPTOP)?
        .create_note(&alpha, "Launch Plan\nstep 1")?;
    world.settle()?;

    let note_srv_id = world
        .device(LAPTOP)?
        .server_document_id(&note_local)?
        .expect("created note must have server document ID");
    assert_eq!(
        folder_names(&mut world, PHONE),
        ["Alpha", "Beta", "Home", "Nested"]
    );
    assert_eq!(
        note_text(&mut world, PHONE, &note_srv_id),
        "Launch Plan\nstep 1"
    );

    // 2. Move `alpha` (with plain unshared child `nested`) under `beta`: because `nested`
    //    has no directly granted descendants and no multi-linked documents, the move commits
    //    without a 409 (`grantedPathCurrency.ts`), leaving `nested` on `alpha`'s retired
    //    parent epoch for lazy client repair on subsequent writes.
    let alpha_ep_before = world.server()?.containers[&alpha].key_epoch_id.clone();
    let nested_ep_before = world.server()?.containers[&nested].key_epoch_id.clone();
    let move_mark = world.mark_requests()?;
    world.device(LAPTOP)?.move_folder(&alpha, &beta)?;
    world.settle()?;
    let move_reqs = world.server()?.requests.since(move_mark, LAPTOP);
    let move_statuses: Vec<_> = move_reqs
        .iter()
        .filter(|r| r.route == "POST /containers/:containerId/move")
        .map(|r| r.outcome)
        .collect();
    assert_eq!(move_statuses, [crate::SimRequestOutcome::Answered(200)]);
    let srv = world.server()?;
    assert_eq!(
        srv.containers[&alpha].parent_id.as_deref(),
        Some(beta.as_str())
    );
    assert_ne!(srv.containers[&alpha].key_epoch_id, alpha_ep_before);
    assert_eq!(srv.containers[&nested].key_epoch_id, nested_ep_before);
    drop(srv);
    let nested_note = world
        .device(PHONE)?
        .create_note(&nested, "Child Note\nafter move")?;
    world.settle()?;
    let nested_srv = world
        .device(PHONE)?
        .server_document_id(&nested_note)?
        .expect("child note created remotely");
    assert_eq!(
        note_text(&mut world, LAPTOP, &nested_srv),
        "Child Note\nafter move"
    );

    // 3. Relink (move) note from `alpha` to `beta` via `POST /documents/:id/link` + `/unlink`.
    let relink_mark = world.mark_requests()?;
    world
        .device(LAPTOP)?
        .move_document(&note_local, &alpha, &beta)?;
    world.settle()?;
    let relink_reqs = world.server()?.requests.since(relink_mark, LAPTOP);
    assert!(
        relink_reqs
            .iter()
            .any(|r| r.route == "POST /documents/:documentId/link")
    );
    assert!(
        relink_reqs
            .iter()
            .any(|r| r.route == "POST /documents/:documentId/unlink")
    );
    assert_eq!(
        world.server()?.documents[&note_srv_id].linked_container_ids,
        vec![beta.clone()]
    );
    assert!(list_doc_ids_in_folder(&mut world, PHONE, &beta).contains(&note_srv_id));
    assert!(
        !list_doc_ids_in_folder(&mut world, PHONE, &alpha).contains(&note_srv_id),
        "unlink tombstone must remove moved note from PHONE's source folder"
    );

    let srv = world.server()?;
    assert_eq!(srv.audit.access_event_rejections, 0);
    assert_eq!(srv.audit.write_header_rejections, 0);
    assert_eq!(srv.audit.auth_signature_rejections, 0);
    drop(srv);
    for dev in [LAPTOP, PHONE] {
        assert_eq!(world.device(dev)?.security_incident_count()?, 0);
    }
    Ok(())
}

#[test]
fn server_mutation_routes_reject_forged_access_events_and_unauthorized_actors()
-> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0004, &[LAPTOP])?;
    let root_id = world.root_folder_id()?;
    let _bob_uid = world.add_member_user(&[BOB_LAPTOP])?;
    world.start_all()?;

    let (alice_event, alice_body, root_hash) = {
        let srv = world.server()?;
        let root_proj = &srv.projections.containers[&root_id];
        let hash = srv.containers[&root_id].manifest_hash.clone();
        let ev_obj = &root_proj.bundles[&hash]["event"];
        (ev_obj["event"].clone(), ev_obj["body"].clone(), hash)
    };
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    let mut http = probe_http(&world, 200);

    // 1. Bit-flipped ML-DSA-87 AccessEvent signature -> 400 invalid_access_event.
    let mut bad_sig_ev = alice_event.clone();
    let mut raw_sig = decode_canonical_base64(bad_sig_ev["signature"].as_str().unwrap()).unwrap();
    raw_sig[0] ^= 0xff;
    bad_sig_ev["signature"] = Value::String(encode_canonical_base64(&raw_sig));
    assert_eq!(
        send_post_json(
            &mut http,
            "/containers/with-metadata-document",
            &alice_tok,
            &json!({ "container": { "event": bad_sig_ev, "body": alice_body }, "metadataDocument": {} }),
        )
        .0,
        400
    );

    // 2. Tampered body (bodyHash mismatch) -> 400 invalid_access_event.
    let mut bad_body = alice_body.clone();
    bad_body["systemSlot"] = json!("sys_v1_tampered");
    assert_eq!(
        send_post_json(
            &mut http,
            "/containers/with-metadata-document",
            &alice_tok,
            &json!({ "container": { "event": alice_event, "body": bad_body }, "metadataDocument": {} }),
        )
        .0,
        400
    );

    // 3. Replaying Alice's signed event under Bob's session -> 403 Forbidden.
    assert_eq!(
        send_post_json(
            &mut http,
            "/containers/with-metadata-document",
            &bob_tok,
            &json!({ "container": { "event": alice_event, "body": alice_body }, "metadataDocument": {} }),
        )
        .0,
        403
    );

    // 4. Bob genuinely signs a `document.link` event targeting Alice's unshared root -> 403.
    let alice_org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let bob_author = enrolled_mutation_author(&mut world, BOB_LAPTOP, &alice_org_id)?;
    let doc_body = json!({
        "blobRewraps": [],
        "eventType": "document.link",
        "containerId": root_id,
        "containerManifestHash": root_hash,
    });
    let signed_doc_ev = tearleads_engine::sync::mutations::sign_access_event(
        &mut world.rng,
        &tearleads_engine::sync::mutations::AccessEventSignInput {
            object_kind: "document",
            object_id: "00000000-0000-4000-8000-000000000099",
            organization_id: &bob_author.organization_id,
            event_type: "document.link",
            previous_manifest_hash: None,
            dependency_manifest_hashes: std::slice::from_ref(&root_hash),
            body: &doc_body,
            event_id: "00000000-0000-4000-8000-000000000098",
            signed_at: "2026-04-01T00:05:00.000Z",
        },
        &bob_author,
    )?;
    assert_eq!(
        send_post_json(
            &mut http,
            "/documents",
            &bob_tok,
            &json!({ "body": doc_body, "event": signed_doc_ev.event }),
        )
        .0,
        403
    );
    assert_eq!(world.server()?.audit.access_event_rejections, 4);
    crate::app_authz_parity_tests::assert_parentless_and_wrong_org_rejected(
        &mut world,
        &mut http,
        &crate::app_authz_parity_tests::AuthzParityTarget {
            bob_author: &bob_author,
            bob_tok: &bob_tok,
            root_id: &root_id,
            root_hash: &root_hash,
            doc_body: &doc_body,
        },
    )
}

pub(crate) fn enrolled_mutation_author(
    world: &mut AppWorld,
    device: &str,
    organization_id: &str,
) -> Result<tearleads_engine::sync::mutations::ContainerMutationAuthor, SimError> {
    let enroll = world.device(device)?.enrollment()?;
    let keys = tearleads_engine::auth::device_enrollment::decode_enrollment_keys(&enroll)?;
    Ok(tearleads_engine::sync::mutations::ContainerMutationAuthor {
        organization_id: organization_id.to_owned(),
        signer_user_id: world.device(device)?.user.user_id.clone(),
        signer_device_id: tearleads_core::canonical::device_signer_name(
            &keys.device_id,
            &enroll.chain_state_hash,
        )
        .unwrap(),
        signer_public_key: keys.signing_public_key.clone(),
        signer_secret_key: keys.signing_secret_key.clone(),
    })
}

#[test]
fn crash_after_document_create_commit_adopts_on_409_retry() -> Result<(), SimError> {
    let mut world = AppWorld::new(0xB100_0005, &[LAPTOP, PHONE])?;
    let root_id = world.root_folder_id()?;
    world.start_all()?;

    let alpha = world.device(LAPTOP)?.create_folder(&root_id, "Alpha")?;
    world.settle()?;
    let existing_docs: std::collections::BTreeSet<String> =
        world.server()?.documents.keys().cloned().collect();

    // Step LAPTOP through prerequisite projection fetches until POST /documents
    // executes and commits on SimServer while its 200 response sits undelivered
    // in LAPTOP's arrival queue.
    let note_local = world
        .device(LAPTOP)?
        .create_note(&alpha, "Crash Adopt\nfrom laptop")?;
    let mut committed_doc_id = None;
    for _ in 0..16 {
        let new_id = world
            .server()?
            .documents
            .keys()
            .find(|id| !existing_docs.contains(*id))
            .cloned();
        if new_id.is_some() {
            committed_doc_id = new_id;
            break;
        }
        if !world.deliver_one_step(LAPTOP)? {
            break;
        }
    }
    let committed_doc_id = committed_doc_id.expect("POST /documents must have committed on server");
    assert_eq!(
        world.device(LAPTOP)?.server_document_id(&note_local)?,
        None,
        "LAPTOP must crash BEFORE receiving the 200 create response"
    );
    world.device(LAPTOP)?.close();

    // While LAPTOP is down, PHONE discovers the committed note and adds a peer edit.
    world.settle()?;
    assert_eq!(
        note_text(&mut world, PHONE, &committed_doc_id),
        "Crash Adopt\nfrom laptop"
    );
    world
        .device(PHONE)?
        .write_text(&committed_doc_id, "Crash Adopt\nfrom laptop\nfrom phone")?;
    world.settle()?;

    // LAPTOP restarts, retries POST /documents -> 409 document_manifest_already_exists -> adopts!
    let retry_mark = world.mark_requests()?;
    world.device(LAPTOP)?.open()?;
    world.device(LAPTOP)?.start_sync()?;
    world.settle()?;
    let laptop_reqs = world.server()?.requests.since(retry_mark, LAPTOP);
    assert!(
        laptop_reqs.iter().any(|r| {
            r.route == "POST /documents"
                && matches!(r.outcome, crate::SimRequestOutcome::Answered(409))
        }),
        "restarted LAPTOP must hit 409 document_manifest_already_exists on retry: {laptop_reqs:?}"
    );
    assert_eq!(
        world
            .device(LAPTOP)?
            .server_document_id(&note_local)?
            .as_deref(),
        Some(committed_doc_id.as_str())
    );
    assert_eq!(
        note_text(&mut world, LAPTOP, &note_local),
        "Crash Adopt\nfrom laptop\nfrom phone"
    );
    assert_eq!(
        note_text(&mut world, PHONE, &committed_doc_id),
        "Crash Adopt\nfrom laptop\nfrom phone"
    );
    for dev in [LAPTOP, PHONE] {
        assert_eq!(world.device(dev)?.security_incident_count()?, 0);
    }
    Ok(())
}

pub(crate) fn assert_unauth_and_stale_rotation_hide_owed_descendants(
    world: &mut AppWorld,
    alpha: &str,
    beta: &str,
    held_move: &Value,
) -> Result<(), SimError> {
    let org_id = world.device(LAPTOP)?.user.organization_id.clone();
    let alice_tok = world.device(LAPTOP)?.initial_session_token().to_owned();
    let bob_tok = world.device(BOB_LAPTOP)?.initial_session_token().to_owned();
    let mut http = probe_http(world, 485);
    let move_path = format!("/containers/{alpha}/move");
    let (alpha_mh, beta_mh) = {
        let srv = world.server()?;
        (
            srv.containers[alpha].manifest_hash.clone(),
            srv.containers[beta].manifest_hash.clone(),
        )
    };
    let bob_author = enrolled_mutation_author(world, BOB_LAPTOP, &org_id)?;
    let mv_body = held_move["body"].clone();
    let (bob_ev, _) = crate::app_authz_parity_tests::sign_test_event(
        &mut world.rng,
        &bob_author,
        (
            "container",
            alpha,
            "container.move",
            Some(&alpha_mh),
            std::slice::from_ref(&beta_mh),
            "00000000-0000-4000-8000-000000000120",
        ),
        &mv_body,
    );
    let before_rej = world.server()?.audit.access_event_rejections;
    let (st_bob, resp_bob) = send_post_json(
        &mut http,
        &move_path,
        &bob_tok,
        &json!({ "body": mv_body, "event": bob_ev }),
    );
    assert_eq!(st_bob, 403);
    assert!(resp_bob.get("requiredContainerIds").is_none());
    assert!(world.server()?.audit.access_event_rejections > before_rej);

    let alice_author = enrolled_mutation_author(world, LAPTOP, &org_id)?;
    let stale_prev = "f".repeat(64);
    let (stale_ev, _) = crate::app_authz_parity_tests::sign_test_event(
        &mut world.rng,
        &alice_author,
        (
            "container",
            alpha,
            "container.move",
            Some(&stale_prev),
            &[beta_mh],
            "00000000-0000-4000-8000-000000000121",
        ),
        &mv_body,
    );
    let (st_stale, resp_stale) = send_post_json(
        &mut http,
        &move_path,
        &alice_tok,
        &json!({ "body": mv_body, "event": stale_ev }),
    );
    assert_eq!(st_stale, 409);
    assert_eq!(resp_stale["code"], "container_mutation_state_stale");
    assert!(resp_stale.get("requiredContainerIds").is_none());
    Ok(())
}
