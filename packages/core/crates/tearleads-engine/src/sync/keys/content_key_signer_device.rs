//! A device with one unsent edit, and a server that chooses what it serves.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates, list_queued_history_updates,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_sqlite::NativeSqliteConnection;

use crate::blobs::PureRustBulkCrypto;
use crate::crdt::document_shape::{initialize_document_kind, set_document_text};
use crate::crdt::{create_document_with_peer_id, encode_base64, export_updates_since};
use crate::editing::CONTAINER_METADATA_APP_KIND;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, SplitMixRng, UserActor, authed_mock_client, signer_keys_for, status_resp,
};
use crate::test_support::{FixedClock, seed_document_stub};

use crate::sync::documents::document_link_set::{DocumentLinkSetOp, mutate_document_link_set};
use crate::sync::hex_lower;
use crate::sync::keys::content_key_signer_fixture::{DOC, ORG, SIGNED_AT};
use crate::sync::keys::crypto_records::{DocumentUpdateRecordMeta, decrypt_document_loro_update};
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_trust::fetch_and_verify_container_projection;
use crate::sync::steps::attach::step_attach::AttachmentSyncStepMachine;
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::policy::step_projection_checkpoints::advance_document_manifest_checkpoint;
use crate::sync::steps::step_http::{
    ConcreteStepPorts, StepHttpEnv, StepRuntimeDeps, SyncStepProgress, run_step_machine_blocking,
};
use crate::sync::steps::step_machine_repair_tests::{
    seed_typed_places_from_projection, seed_typed_places_from_query_response,
};
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::sync::{SyncError, WriterKeyMap};

const UPDATE: &str = "11111111-2222-4333-8444-555555555501";
const EDIT: &str = "Written after the key was replaced";
const NOW_MS: u64 = 1_775_044_800_000;

/// What somebody wrote into a document.
pub(in crate::sync) struct Edit {
    pub(in crate::sync) update_id: &'static str,
    pub(in crate::sync) text: &'static str,
    /// The number of the writer's device.
    pub(in crate::sync) peer_id: u64,
}

const OWN_EDIT: Edit = Edit {
    update_id: UPDATE,
    text: EDIT,
    peer_id: 77,
};

/// An account as `GET /auth/user-identity/{userId}` answers for it.
fn identity_response(account: &UserActor) -> Value {
    let pop = crate::test_support::test_signed_root_identity_pop(
        "https://api.example",
        &account.author.signer_user_id,
        &account.author.signer_public_key,
        &account.author.signer_secret_key,
        &account.target.public_key,
    );
    json!({
        "userId": account.author.signer_user_id,
        "signingPublicKey": encode_canonical_base64(&account.author.signer_public_key),
        "signingKeyFingerprint": account.author.signer_key_fingerprint(),
        "encapsulationPublicKey": encode_canonical_base64(&account.target.public_key),
        "encapsulationKeyFingerprint": hex_lower(&sha256_bytes(&account.target.public_key)),
        "rootIdentityPop": pop,
    })
}

/// A device that has the document and one edit that it did not send yet.
pub(in crate::sync) struct Device {
    pub(in crate::sync) storage: NativeSqliteConnection,
    pub(in crate::sync) app_kind: &'static str,
    pub(in crate::sync) local_id: &'static str,
    /// The bundles of older epochs that the server answers a sync with.
    pub(in crate::sync) older: Vec<Value>,
    pub(in crate::sync) exec: DefaultSyncLaneExecutor,
    held: HeldProjectionCitations,
}

pub(in crate::sync) struct Pass {
    pub(in crate::sync) result: Result<(), SyncError>,
    /// The bodies of what the device sent: edits, or changes of the folders.
    pub(in crate::sync) pushed: Vec<Value>,
}

impl Device {
    pub(in crate::sync) fn new(user: &UserActor, known: &[&UserActor]) -> Self {
        Self::writing(user, known, &OWN_EDIT)
    }

    pub(in crate::sync) fn writing(user: &UserActor, known: &[&UserActor], edit: &Edit) -> Self {
        Self::with("documents", "local-doc", user, known, edit)
    }

    /// A device whose edit is to the name of the folder `container_id`.
    pub(in crate::sync) fn renaming(
        container_id: &'static str,
        user: &UserActor,
        known: &[&UserActor],
    ) -> Self {
        Self::with(
            CONTAINER_METADATA_APP_KIND,
            container_id,
            user,
            known,
            &OWN_EDIT,
        )
    }

    fn with(
        app_kind: &'static str,
        local_id: &'static str,
        user: &UserActor,
        known: &[&UserActor],
        edit: &Edit,
    ) -> Self {
        let mut storage = NativeSqliteConnection::open_memory().unwrap();
        ensure_full_database_schema(&mut storage, NOW_MS.try_into().unwrap()).unwrap();
        queue_edit(&mut storage, app_kind, local_id, edit);
        let mut exec = DefaultSyncLaneExecutor::new(
            user.author.clone(),
            user.caller_keys(),
            app_kind,
            edit.peer_id,
        );
        let signers: WriterKeyMap = signer_keys_for(known);
        for (identity, key) in signers {
            exec.register_trusted_signer_key(identity, key).unwrap();
        }
        Self {
            storage,
            app_kind,
            local_id,
            older: Vec::new(),
            exec,
            held: HeldProjectionCitations::default(),
        }
    }

    /// Another operation of the device verifies the document as `seen`.
    pub(in crate::sync) fn records(&mut self, seen: &Value) {
        advance_document_manifest_checkpoint(
            &mut self.storage,
            crate::sync::ServedProjectionRef::from_wire(seen),
            None,
            true,
            SIGNED_AT,
        )
        .unwrap();
        self.exec.note_trust_commit();
    }

    /// The sync lane reads `folder`.
    pub(in crate::sync) fn loads(&mut self, folder: &Value) {
        let answer = |_: &HttpRequest| encode_container_query_response(&[folder]);
        let mut http = DynamicMockHttp::new(answer);
        let _ = fetch_and_verify_container_projection(
            &mut self.exec,
            &mut self.storage,
            &mut authed_mock_client(&mut http, &FixedClock(NOW_MS)),
            &mut self.held,
            folder["containerId"].as_str().unwrap(),
            SIGNED_AT,
        )
        .unwrap();
    }

    /// Links the document to `folder`, or takes it out of there.
    pub(in crate::sync) fn relink(
        &mut self,
        op: DocumentLinkSetOp,
        folder: &Value,
        projection: &Value,
    ) -> Pass {
        self.relink_with(op, || folder.clone(), || projection.clone())
    }

    /// [`Self::relink`], where the server is asked for what it answers each time.
    pub(in crate::sync) fn relink_with(
        &mut self,
        op: DocumentLinkSetOp,
        folder: impl Fn() -> Value,
        mut projection: impl FnMut() -> Value,
    ) -> Pass {
        let first = folder();
        seed_typed_places_from_projection(&mut self.storage, self.app_kind, self.local_id, &first);
        let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
            if request.url.ends_with("/documents/writer-projections/query") {
                encode_document_query_response(&projection())
            } else if request
                .url
                .ends_with("/containers/writer-projections/query")
            {
                encode_container_query_response(&[&folder()])
            } else {
                status_resp(200, &json!({ "attachments": [] }))
            }
        });
        let clock = FixedClock(NOW_MS);
        let mut client = authed_mock_client(&mut http, &clock);
        let mut rng = SplitMixRng(0x11CC + op as u64);
        let mut ports = crate::sync::MutationPorts::new(
            &mut self.exec,
            &mut self.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut self.held,
        );
        let result = mutate_document_link_set(
            &mut ports,
            DOC,
            first["containerId"].as_str().unwrap(),
            op,
            SIGNED_AT,
        );
        let sent = http.requests.into_iter();
        let changes = sent.filter(|request| request.url.ends_with("link"));
        Pass {
            result: result.map(drop),
            pushed: changes.filter_map(|request| request.body).collect(),
        }
    }

    /// Reads the document to upload what is attached to it.
    pub(in crate::sync) fn attach(&mut self, projection: &Value) -> Pass {
        seed_typed_places_from_projection(
            &mut self.storage,
            self.app_kind,
            self.local_id,
            projection,
        );
        let answer = |_: &HttpRequest| encode_document_query_response(projection);
        let mut http = DynamicMockHttp::new(answer);
        let mut machine = AttachmentSyncStepMachine::new(self.local_id, DOC);
        let clock = FixedClock(NOW_MS);
        let mut client = authed_mock_client(&mut http, &clock);
        let mut rng = SplitMixRng(0xA77);
        let mut ports = SyncLanePorts::new(
            &mut self.storage,
            &mut client,
            &PureRustBulkCrypto,
            &mut rng,
            &mut self.held,
        );
        let result = run_step_machine_blocking(&mut self.exec, &mut ports, SIGNED_AT, |d, i| {
            machine.step(d, i)
        });
        Pass {
            result,
            pushed: Vec::new(),
        }
    }

    /// Records that the device read the document with the key of `bundle`.
    pub(in crate::sync) fn has_read(&mut self, bundle: &Value) {
        let _ = self
            .storage
            .exec(&SqlQuery {
                sql: r#"UPDATE "documents" SET content_key_bundle = ?1"#.to_owned(),
                bindings: vec![SqlValue::Text(bundle.to_string())],
            })
            .unwrap();
    }

    /// How many edits the device still has to send.
    pub(in crate::sync) fn queued(&mut self) -> usize {
        list_queued_history_updates(&mut self.storage, self.app_kind, self.local_id)
            .unwrap()
            .len()
    }

    pub(in crate::sync) fn incident_codes(&mut self) -> Vec<String> {
        let incidents = list_security_incidents(&mut self.storage, 8).unwrap();
        incidents.into_iter().map(|it| it.code).collect()
    }

    /// One document pass against a server that serves `projection` and knows
    /// the accounts `accounts`.
    pub(in crate::sync) fn sync(&mut self, projection: &Value, accounts: &[&UserActor]) -> Pass {
        self.sync_with(accounts, |_| projection.clone())
    }

    /// [`Self::sync`], where `served` runs while a read of the document is on its
    /// way and says what the server answers.
    pub(in crate::sync) fn sync_with(
        &mut self,
        accounts: &[&UserActor],
        mut served: impl FnMut(&mut Self) -> Value,
    ) -> Pass {
        self.sync_answering(accounts, |device, request| {
            let url = request.url.as_str();
            if url.ends_with("/documents/writer-projections/query") {
                Some(encode_document_query_response(&served(device)))
            } else if url.ends_with("/containers/writer-projections/query") {
                Some(as_folder_name(&encode_document_query_response(&served(
                    device,
                ))))
            } else {
                None
            }
        })
    }

    /// [`Self::sync`] against a server that asks `answer` first.
    pub(in crate::sync) fn sync_answering(
        &mut self,
        accounts: &[&UserActor],
        mut answer: impl FnMut(&mut Self, &HttpRequest) -> Option<HttpResponse>,
    ) -> Pass {
        let mut rng = SplitMixRng(0x5EED);
        let mut machine = DocumentSyncStepMachine::new(self.app_kind, self.local_id, DOC);
        let mut incoming = None;
        let mut pushed = Vec::new();
        for _ in 0..24 {
            let mut deps = StepRuntimeDeps::<
                ConcreteStepPorts<NativeSqliteConnection, PureRustBulkCrypto, SplitMixRng>,
            > {
                exec: &mut self.exec,
                storage: &mut self.storage,
                blob_store: None,
                crypto: &PureRustBulkCrypto,
                rng: &mut rng,
                held_citations: &mut self.held,
                editing_sessions: None,
                env: StepHttpEnv {
                    api_origin: "https://api.example",
                    bearer_token: Some("tok-1"),
                    now_ms: NOW_MS,
                    now_iso: "2026-04-07T00:00:05.000Z",
                },
            };
            let request = match machine.step(&mut deps, incoming.take()) {
                Ok(SyncStepProgress::NeedHttp(request)) => request,
                Ok(SyncStepProgress::Done(())) => {
                    return Pass {
                        result: Ok(()),
                        pushed,
                    };
                }
                Err(err) => {
                    return Pass {
                        result: Err(err),
                        pushed,
                    };
                }
            };
            let url = request.url.as_str();
            let resp = if let Some(found) = answer(self, &request) {
                seed_typed_places_from_query_response(
                    &mut self.storage,
                    self.app_kind,
                    self.local_id,
                    url,
                    &found,
                );
                found
            } else if let Some((_, user_id)) = url.split_once("/auth/user-identity/") {
                accounts
                    .iter()
                    .find(|account| account.author.signer_user_id == user_id)
                    .map_or_else(not_found, |account| {
                        status_resp(200, &identity_response(account))
                    })
            } else if url.contains("/auth/device-states/") {
                not_found()
            } else if url.ends_with(&format!("/documents/{DOC}/sync")) {
                let body: Value = serde_json::from_slice(&request.body).unwrap();
                let answer = accept_push(&body, &self.older);
                if body["outgoingUpdates"]
                    .as_array()
                    .is_some_and(|updates| !updates.is_empty())
                {
                    pushed.push(body);
                }
                answer
            } else {
                panic!("unexpected request: {url}")
            };
            incoming = Some(Ok(resp));
        }
        panic!("the pass did not end");
    }
}

fn not_found() -> HttpResponse {
    status_resp(404, &json!({ "error": "not found" }))
}

/// Whether the holder of `key` can read the edit that the device sent.
pub(in crate::sync) fn opens(pass: &Pass, epoch: u32, key: &[u8; 32]) -> bool {
    let Some(body) = pass.pushed.first() else {
        return false;
    };
    let update = &body["outgoingUpdates"][0];
    let text = |field: &str| update[field].as_str().unwrap();
    let opened = decrypt_document_loro_update(
        &PureRustBulkCrypto,
        key,
        &DocumentUpdateRecordMeta {
            organization_id: ORG,
            document_id: DOC,
            content_key_epoch: epoch,
            update_id: UPDATE,
            partial_start_vv: text("partialStartVersionVector"),
            partial_end_vv: text("partialEndVersionVector"),
            dependency_vv: text("dependencyVersionVector"),
        },
        text("plaintextHash"),
        text("encryptedData"),
    );
    opened.is_ok_and(|plain| {
        plain
            .windows(EDIT.len())
            .any(|window| window == EDIT.as_bytes())
    })
}

/// The same answer as one that asks for a folder together with its name.
fn as_folder_name(answer: &HttpResponse) -> HttpResponse {
    let mut answer: Value = serde_json::from_slice(&answer.body).unwrap();
    let mut document = answer["results"][0]["projection"].take();
    let folder = document
        .as_object_mut()
        .unwrap()
        .remove("authorizingContainerPaths")
        .unwrap()[0]
        .clone();
    answer["results"][0] = json!({
        "containerId": folder["containerId"], "projection": folder, "metadataDocument": document,
    });
    status_resp(200, &answer)
}

fn accept_push(body: &Value, older: &[Value]) -> HttpResponse {
    let ids: Vec<&Value> = body["outgoingUpdates"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|update| &update["id"])
        .collect();
    status_resp(
        200,
        &json!({
            "documentId": DOC, "commitLsn": "0/0", "commitLsnMode": "untracked",
            "acceptedOutgoingUpdateIds": ids, "contentKeyBundles": older, "updates": [],
            "pullPage": {
                "hasMore": false, "nextCursor": Value::Null,
                "throughUpdateCount": 0, "throughUpdateId": Value::Null,
            },
        }),
    )
}

fn queue_edit(storage: &mut NativeSqliteConnection, app_kind: &str, local_id: &str, edit: &Edit) {
    let doc = create_document_with_peer_id(edit.peer_id).unwrap();
    initialize_document_kind(&doc, "note").unwrap();
    set_document_text(&doc, edit.text).unwrap();
    let update = export_updates_since(&doc, None).unwrap();
    seed_document_stub(storage, app_kind, local_id, DOC);
    append_history_updates(
        storage,
        &[DocumentHistoryUpdate {
            id: format!("queued:{}", edit.update_id),
            app_kind: app_kind.to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&update),
            created_at: SIGNED_AT.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: edit.update_id.to_owned(),
                rekey_count: 0,
                partial: None,
            },
        }],
    )
    .unwrap();
}
