use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;

use loro::LoroDoc;
use serde_json::{Value, json};
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::pqc::ml_dsa87_verify;
use tearleads_engine::crdt::export_all_updates;
use tearleads_engine::sync::crypto::auth_challenge_signing_bytes;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::mutations::wraps::build_container_user_wrap;
use tearleads_engine::sync::mutations::{
    UserEncryptionTarget, build_container_key_epoch_json, derive_container_manifest_from_state,
};
use tearleads_host::clock_rng::NativeRng;
use zeroize::Zeroizing;

use crate::cli_transfer_mock_state::{StoredContainer, StoredDoc, TransferState};
use crate::cli_transfer_mock_write::compute_sorted_wrap_targets;
use crate::error::CliError;
use crate::online_sync_mock_attachments::memberships_payload;
use crate::online_sync_mock_crypto::{CTR_ROOT, CryptoFixture, ORG_PERSONAL, USER_ID};
use crate::online_sync_mock_docs::{BuildDocSpec, build_document};

pub(crate) struct TransferMockServer {
    pub(crate) origin: String,
    pub(crate) state: Arc<Mutex<TransferState>>,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl TransferMockServer {
    pub(crate) fn lock(&self) -> Result<MutexGuard<'_, TransferState>, CliError> {
        self.state
            .lock()
            .map_err(|_| CliError::Runtime("mock server lock poisoned".to_owned()))
    }

    pub(crate) fn start(entropy_fill: u8, expected_sign_origin: String) -> Result<Self, CliError> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;
        let origin = format!("http://127.0.0.1:{}", addr.port());
        let sign_origin = if expected_sign_origin.is_empty() {
            origin.clone()
        } else {
            expected_sign_origin
        };
        let state = Arc::new(Mutex::new(build_initial_transfer_state(
            entropy_fill,
            sign_origin,
        )?));
        let stop = Arc::new(AtomicBool::new(false));
        let state_bg = Arc::clone(&state);
        let stop_bg = Arc::clone(&stop);

        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        handle_conn(&mut stream, &state_bg);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self {
            origin,
            state,
            stop,
            handle: Some(handle),
        })
    }

    pub(crate) fn set_omit_device_chain(&self, omit: bool) {
        if let Ok(mut s) = self.state.lock() {
            s.omit_device_chain = omit;
        }
    }

    pub(crate) fn created_system_slots(&self) -> Vec<String> {
        self.state.lock().map_or_else(
            |_| Vec::new(),
            |s| {
                s.containers
                    .values()
                    .filter_map(|c| c.system_slot.clone())
                    .collect()
            },
        )
    }

    pub(crate) fn counts(&self) -> (usize, usize, usize) {
        self.state.lock().map_or((0, 0, 0), |s| {
            (
                s.created_container_count,
                s.created_doc_count,
                s.logout_calls,
            )
        })
    }
}

impl Drop for TransferMockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn build_initial_transfer_state(
    entropy_fill: u8,
    sign_origin: String,
) -> Result<TransferState, CliError> {
    let fx = CryptoFixture::from_entropy(entropy_fill)?;
    let (root_ctr, root_meta) = build_spec_root_container(&fx)?;
    let mut containers = BTreeMap::new();
    let _ = containers.insert(root_ctr.id.clone(), root_ctr);
    let mut meta_docs = BTreeMap::new();
    let _ = meta_docs.insert(root_meta.id.clone(), root_meta);
    Ok(TransferState {
        sign_origin,
        challenge_hex: "c".repeat(64),
        fx,
        containers,
        docs: BTreeMap::new(),
        meta_docs,
        created_container_count: 0,
        created_doc_count: 0,
        logout_calls: 0,
        omit_device_chain: false,
        misnamed: BTreeMap::new(),
        fail_next_write_sync: BTreeMap::new(),
        peer_updates_on_next_push: BTreeMap::new(),
    })
}

fn build_spec_root_container(fx: &CryptoFixture) -> Result<(StoredContainer, StoredDoc), CliError> {
    let kek = Zeroizing::new([0x31_u8; 32]);
    let kek_epoch_id = compute_container_kek_material_id(CTR_ROOT, 1, &kek)?;
    let kek_kp = derive_container_kek_wrapping_key_pair(CTR_ROOT, &kek)?;
    let kek_pk_b64 = encode_canonical_base64(&kek_kp.public_key);
    let meta_doc_id = format!("meta-{CTR_ROOT}");
    let direct_grants =
        json!([{ "subjectType": "user", "subjectId": USER_ID, "accessLevel": "admin" }]);
    let user_heads = json!([{
        "userId": USER_ID,
        "userDeviceStateHash": fx.device_state_hash,
        "userKeyEpoch": 1,
        "keyFingerprint": fx.user_enc_fp,
    }]);
    let body = json!({
        "eventType": "container.create",
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "systemSlot": Value::Null,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": user_heads,
        "containerKeyEpochId": kek_epoch_id,
        "containerKeyPublicKey": kek_pk_b64,
    });
    let (event, event_hash) = fx.sign_access_event(
        "container",
        CTR_ROOT,
        ORG_PERSONAL,
        "container.create",
        &[],
        &body,
    )?;
    let state = json!({
        "version": 1,
        "containerId": CTR_ROOT,
        "organizationId": ORG_PERSONAL,
        "epoch": 1,
        "previousManifestHash": Value::Null,
        "eventHash": event_hash,
        "metadataDocumentId": meta_doc_id,
        "parentContainerId": Value::Null,
        "parentManifestHash": Value::Null,
        "systemSlot": Value::Null,
        "directGrants": direct_grants,
        "referencedPrincipalHeads": [],
        "referencedUserDeviceHeads": user_heads,
        "containerKeyEpochId": kek_epoch_id,
        "containerKeyPublicKey": kek_pk_b64,
    });
    let derived = derive_container_manifest_from_state(&state)?;
    let kek_level =
        build_root_kek_level(fx, &kek, &kek_epoch_id, &derived.manifest_hash, &event_hash)?;
    let bundle = json!({
        "event": { "event": event, "body": body, "eventHash": event_hash },
        "manifest": derived.manifest,
        "manifestHash": derived.manifest_hash,
        "state": derived.state,
    });
    let root_meta = build_root_meta_doc(
        fx,
        &meta_doc_id,
        &derived.manifest_hash,
        &kek_epoch_id,
        &kek_kp.public_key,
    )?;
    Ok((
        StoredContainer {
            id: CTR_ROOT.to_owned(),
            org_id: ORG_PERSONAL.to_owned(),
            parent_id: None,
            system_slot: None,
            meta_doc_id: root_meta.id.clone(),
            manifest_hash: derived.manifest_hash,
            bundle,
            kek_level,
        },
        root_meta,
    ))
}

fn build_root_kek_level(
    fx: &CryptoFixture,
    kek: &[u8; 32],
    kek_epoch_id: &str,
    manifest_hash: &str,
    event_hash: &str,
) -> Result<Value, CliError> {
    let mut rng = NativeRng;
    let user_target = UserEncryptionTarget {
        user_id: USER_ID.to_owned(),
        user_device_state_hash: fx.device_state_hash.clone(),
        user_key_epoch: 1,
        key_fingerprint: fx.user_enc_fp.clone(),
        public_key: fx.user_enc_pk.clone(),
    };
    let (user_wrap, _, _) =
        build_container_user_wrap(&mut rng, kek_epoch_id, manifest_hash, &user_target, kek)?;
    let wraps = vec![user_wrap];
    let key_epoch =
        build_container_key_epoch_json(CTR_ROOT, kek_epoch_id, 1, manifest_hash, event_hash, None);
    let targets = compute_sorted_wrap_targets(&wraps);
    let key_epoch_hash = compute_container_key_epoch_hash(&key_epoch)?;
    let key_target_hash =
        compute_container_kek_recipient_target_hash(&Value::Array(targets.clone()))?;
    Ok(json!({
        "accessManifestHash": manifest_hash,
        "containerId": CTR_ROOT,
        "containerKeyEpoch": 1,
        "containerKeyEpochId": kek_epoch_id,
        "containerManifestHistory": [],
        "keyEpoch": key_epoch,
        "keyEpochHash": key_epoch_hash,
        "keyring": Value::Null,
        "keyTargetHash": key_target_hash,
        "parentContainerKeyEpochId": Value::Null,
        "recipientTargets": targets,
        "wraps": wraps,
    }))
}

fn build_root_meta_doc(
    fx: &CryptoFixture,
    meta_doc_id: &str,
    manifest_hash: &str,
    kek_epoch_id: &str,
    kek_pk: &[u8],
) -> Result<StoredDoc, CliError> {
    let meta_loro = LoroDoc::new();
    meta_loro
        .set_peer_id(101)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    meta_loro
        .get_map("container")
        .insert("name", "Root")
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    meta_loro.commit();
    let meta_bytes =
        export_all_updates(&meta_loro).map_err(|e| CliError::Runtime(e.to_string()))?;
    let auth_hashes = [manifest_hash];
    let built_meta = build_document(
        fx,
        &BuildDocSpec {
            doc_id: meta_doc_id,
            org_id: ORG_PERSONAL,
            container_id: CTR_ROOT,
            container_manifest_hash: manifest_hash,
            container_kek_epoch_id: kek_epoch_id,
            container_kek_pk: kek_pk,
            authorizing_hashes: &auth_hashes,
            dek_seed: 0x77,
            loro_bytes: &meta_bytes,
            update_id: "55555555-5555-4555-8555-000000000001",
        },
    )?;
    Ok(StoredDoc {
        id: built_meta.id,
        org_id: built_meta.org_id,
        container_id: built_meta.container_id,
        manifest_hash: built_meta.manifest_hash,
        bundle: built_meta.bundle,
        history: Vec::new(),
        kek_targets: built_meta.kek_targets,
        content_key_bundle: built_meta.content_key_bundle,
        updates: vec![built_meta.sync_update],
    })
}

fn handle_conn(stream: &mut TcpStream, state_lock: &Arc<Mutex<TransferState>>) {
    let Ok(cloned) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(cloned);
    let mut req_line = String::new();
    if reader.read_line(&mut req_line).is_err() {
        return;
    }
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_path = parts.next().unwrap_or("");
    let path = raw_path.split('?').next().unwrap_or(raw_path);
    let mut content_len = 0_usize;
    let mut authed = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).is_err() || line == "\r\n" || line == "\n" || line.is_empty()
        {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            content_len = v.trim().parse::<usize>().unwrap_or(0);
        }
        if let Some(v) = lower.strip_prefix("authorization:")
            && v.trim() == "bearer tok-transfer"
        {
            authed = true;
        }
    }
    let mut body_bytes = vec![0_u8; content_len];
    if content_len > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }
    let body: Value = if body_bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&body_bytes).unwrap_or(Value::Null)
    };

    let (status, resp_json) = match state_lock.lock() {
        Ok(mut st) => route(method, path, &body, authed, &mut st),
        Err(_) => (500, json!({ "error": "lock poisoned" })),
    };
    let payload = serde_json::to_vec(&resp_json).unwrap_or_default();
    let header = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        payload.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&payload);
    let _ = stream.flush();
}

fn route(
    method: &str,
    path: &str,
    body: &Value,
    authed: bool,
    st: &mut TransferState,
) -> (u16, Value) {
    match (method, path) {
        ("POST", "/auth/challenge") => (200, json!({ "challenge": st.challenge_hex })),
        ("POST", "/auth/verify") => verify_auth(body, st),
        ("POST", "/auth/logout") if authed => {
            st.logout_calls += 1;
            (200, json!({ "ok": true }))
        }
        ("GET", "/organization-memberships") if authed => (200, memberships_payload()),
        ("GET", p) if authed && p == format!("/auth/device-states/{USER_ID}") => {
            if st.omit_device_chain {
                (200, json!({ "head": Value::Null, "links": [] }))
            } else {
                (
                    200,
                    json!({
                        "head": { "version": 1, "stateHash": st.fx.device_state_hash },
                        "links": [st.fx.device_link_v1],
                    }),
                )
            }
        }
        ("GET", "/auth/device-state/keys") if authed => (
            200,
            json!({
                "head": { "version": 1, "stateHash": st.fx.device_state_hash },
                "keyEnvelopes": st.fx.device_key_envelopes,
                "sealedUserKeyring": Value::Null,
            }),
        ),
        ("POST", "/containers/parent-lanes/query") if authed => (200, st.handle_parent_lanes(body)),
        ("POST", "/containers/writer-projections/query") if authed => {
            (200, st.handle_container_projections(body))
        }
        ("POST", "/containers/with-metadata-document") if authed => {
            match st.handle_create_container(body) {
                Ok(v) => v,
                Err(e) => (400, json!({ "error": e.to_string() })),
            }
        }
        ("POST", "/containers/documents/query") if authed => (200, st.handle_doc_lanes(body)),
        ("POST", "/documents/writer-projections/query") if authed => {
            (200, st.handle_doc_projections(body))
        }
        ("POST", "/documents") if authed => match st.handle_create_document(body) {
            Ok(v) => v,
            Err(e) => (400, json!({ "error": e.to_string() })),
        },
        ("POST", p) if authed && p.starts_with("/documents/") && p.ends_with("/link") => {
            let doc_id = p
                .trim_start_matches("/documents/")
                .trim_end_matches("/link");
            match st.handle_link_document(doc_id, body) {
                Ok(v) => v,
                Err(e) => (400, json!({ "error": e.to_string() })),
            }
        }
        ("POST", p) if authed && p.starts_with("/documents/") && p.ends_with("/sync") => {
            let doc_id = p
                .trim_start_matches("/documents/")
                .trim_end_matches("/sync");
            st.handle_doc_sync(doc_id, body)
        }
        _ => (404, json!({ "error": "not found" })),
    }
}

fn verify_auth(body: &Value, st: &TransferState) -> (u16, Value) {
    let fp = body
        .get("fingerprint")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig_b64 = body.get("signature").and_then(Value::as_str).unwrap_or("");
    let ok = fp == st.fx.root_sign_fp
        && decode_canonical_base64(sig_b64).is_some_and(|sig| {
            auth_challenge_signing_bytes(&st.sign_origin, &st.challenge_hex, fp)
                .is_ok_and(|msg| ml_dsa87_verify(&sig, &msg, &st.fx.root_sign_pk, &[]))
        });
    if ok {
        (
            200,
            json!({
                "authenticated": true,
                "token": "tok-transfer",
                "userId": USER_ID,
                "organizationId": ORG_PERSONAL,
                "rootContainerId": CTR_ROOT,
                "isRoot": false,
            }),
        )
    } else {
        (401, json!({ "error": "invalid signature" }))
    }
}
