//! Reusable live-API Rust test client wrapping real `NativeAccountStore`,
//! `NativeHttpPort`, `NativeWebSocketPort`, `SyncEngine`, and
//! `DefaultSyncLaneExecutor` against the live `@tearleads/api` Hono + `PGlite` +
//! WebSocket server.

#![allow(clippy::unwrap_used, clippy::expect_used, dead_code, unreachable_pub)]

use std::sync::LazyLock;
use std::thread;
use std::time::{Duration, Instant};

use loro::LoroDoc;
use tearleads_client::ports::ClockPort;
use tearleads_client::repos::documents::{find_document_by_server_id, get_document_projection};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::canonical::{StringSet, device_signer_name};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::device::progress::UserDeviceChain;
use tearleads_core::transparency::parse_transparency_trust_manifest;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{read_document_text, set_document_text};
use tearleads_engine::crdt::{encode_base64, encode_version_vector, export_updates_since};
use tearleads_engine::sync::auth::{AuthenticateOptions, fetch_and_pin_user_identity};
use tearleads_engine::sync::coordinator::{SyncEngine, SyncEngineConfig, SyncEngineDeps};
use tearleads_engine::sync::crypto::derive_user_encryption_key_pair;
use tearleads_engine::sync::device_chain::{
    SyncUserDeviceChainParams, SyncedUserDeviceChain, fetch_and_open_user_device_keys,
    sync_user_device_chain,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::executor::DefaultSyncLaneExecutor;
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::author::{ContainerMutationAuthor, UserEncryptionTarget};
use tearleads_engine::sync::mutations::wraps::CallerUnwrapKeys;
use tearleads_engine::sync::realtime::RealtimeEffects;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::http_port::{NativeHttpConfig, NativeHttpPort};
use tearleads_host::targets::TargetName;
use tearleads_host::ws_port::{NativeWebSocketPort, WebSocketPoll};
use zeroize::Zeroizing;

pub use super::provision::{ProvisionData, ProvisionedUser, TempDir, load_provision_data};

pub const APP_KIND: &str = "note";
pub static NOW_ISO: LazyLock<String> = LazyLock::new(|| NativeClock.now_iso());

pub struct LiveClient {
    pub _temp_dir: TempDir,
    pub store: NativeAccountStore,
    pub http: NativeHttpPort,
    pub ws: NativeWebSocketPort,
    pub crypto: PureRustBulkCrypto,
    pub clock: NativeClock,
    pub rng: NativeRng,
    pub engine: SyncEngine,
    pub executor: DefaultSyncLaneExecutor,
    pub own_chain: UserDeviceChain,
    pub own_state_hashes: Vec<String>,
    pub recovered_epoch1_secret: Zeroizing<[u8; 32]>,
    pub user_id: String,
}

macro_rules! with_deps {
    ($self:ident, |$deps:ident| $body:expr) => {{
        let (db, blobs) = $self.store.split_mut();
        let mut $deps = SyncEngineDeps {
            storage: db,
            http: &mut $self.http,
            ws: &mut $self.ws,
            blob_store: blobs,
            crypto: &$self.crypto,
            clock: &$self.clock,
            rng: &mut $self.rng,
        };
        $body
    }};
}

impl LiveClient {
    pub fn boot(
        label: &str,
        provision: &ProvisionData,
        user: &ProvisionedUser,
        device_idx: usize,
        acting_org_id: &str,
        peer_id: u64,
    ) -> Self {
        let temp_dir = TempDir::new(label);
        let device = user.devices.get(device_idx).expect("device index");
        let fp = hex_lower(&sha256_bytes(&device.signing_pk));
        let now_ms = i64::try_from(NativeClock.now_ms()).unwrap_or(1_765_000_000_000);
        let mut store = NativeAccountStore::open_persistent(
            temp_dir.path(),
            TargetName::Development,
            &fp,
            &device.signing_sk,
            now_ms,
        )
        .expect("open persistent NativeAccountStore");
        let mut http = NativeHttpPort::new(NativeHttpConfig::new(&provision.api_origin).unwrap())
            .expect("NativeHttpPort");
        let mut ws = NativeWebSocketPort::new();
        let crypto = PureRustBulkCrypto;
        let clock = NativeClock;
        let mut rng = NativeRng;

        let manifest =
            parse_transparency_trust_manifest(&provision.transparency_trust_manifest_json)
                .expect("valid transparencyTrustManifestJson in provision.json");
        let mut engine = SyncEngine::new(SyncEngineConfig {
            api_origin: provision.api_origin.clone(),
            app_kind: APP_KIND.to_owned(),
            user_id: user.user_id.clone(),
            device_id: device.device_id.clone(),
        })
        .with_transparency_manifest(Some(manifest.clone()));
        engine
            .load_organization_pauses(StringSet::new(), tearleads_client::ports::StringMap::new());

        {
            let (db, blobs) = store.split_mut();
            let mut deps = SyncEngineDeps {
                storage: db,
                http: &mut http,
                ws: &mut ws,
                blob_store: blobs,
                crypto: &crypto,
                clock: &clock,
                rng: &mut rng,
            };
            let _authed = engine
                .authenticate(
                    &mut deps,
                    &device.signing_pk,
                    &device.signing_sk,
                    &AuthenticateOptions {
                        user_id: Some(&user.user_id),
                        ..AuthenticateOptions::default()
                    },
                )
                .expect("authenticate via POST /auth/challenge + /auth/verify");
        }

        // Pin & verify BOTH Alice and Bob identities + device chains via live HTTP.
        let mut client = engine
            .http_client(&mut http, &clock)
            .expect("engine http_client");
        let alice_synced = pin_and_verify_user_chain(store.db_mut(), &mut client, &provision.alice);
        let bob_synced = pin_and_verify_user_chain(store.db_mut(), &mut client, &provision.bob);

        let own_synced = if user.user_id == provision.alice.user_id {
            &alice_synced
        } else {
            &bob_synced
        };
        let own_chain = own_synced.chain.clone();
        let own_state_hashes: Vec<String> = own_synced
            .advance
            .state_hashes
            .iter()
            .map(|h| hex_lower(h))
            .collect();
        let own_head_state = own_synced
            .advance
            .head
            .clone()
            .expect("verified own chain head state");
        let recovered = fetch_and_open_user_device_keys(
            store.db_mut(),
            &mut client,
            &crypto,
            &own_chain,
            &own_head_state,
            &device.enc_sk,
        )
        .expect("recover user encryption keys via GET /auth/device-state/keys");
        let epoch1_secret = recovered
            .secrets_by_epoch
            .get(&1)
            .cloned()
            .expect("recovered epoch 1 secret");
        let enc_kp = derive_user_encryption_key_pair(&epoch1_secret)
            .expect("derive user encryption keypair");
        let user_enc_fp = hex_lower(&sha256_bytes(&enc_kp.public_key));
        assert_eq!(enc_kp.public_key, user.user_enc_pk);

        let mut caller_keys = CallerUnwrapKeys::default();
        caller_keys
            .user_secret_keys_by_fingerprint
            .insert(user_enc_fp, enc_kp.secret_key);

        let own_head_hash = own_chain
            .head_state_hash
            .as_deref()
            .expect("own head_state_hash");
        let signer_device_id =
            device_signer_name(&device.device_id, own_head_hash).expect("device signer name");
        let author = ContainerMutationAuthor {
            organization_id: acting_org_id.to_owned(),
            signer_user_id: user.user_id.clone(),
            signer_device_id,
            signer_public_key: device.signing_pk.clone(),
            signer_secret_key: device.signing_sk.clone(),
        };
        let alice_h = alice_synced
            .chain
            .head_state_hash
            .clone()
            .unwrap_or_else(|| provision.alice.user_device_state_hash.clone());
        let bob_h = bob_synced
            .chain
            .head_state_hash
            .clone()
            .unwrap_or_else(|| provision.bob.user_device_state_hash.clone());
        let mut executor = DefaultSyncLaneExecutor::new(author, caller_keys, APP_KIND, peer_id);
        executor.set_transparency_manifest(Some(manifest));
        executor
            .register_synced_user_chain(&provision.alice.root_signing_pk, &alice_synced)
            .expect("Alice chain");
        executor
            .register_synced_user_chain(&provision.bob.root_signing_pk, &bob_synced)
            .expect("Bob chain");
        for (target_user, head_hash) in [(&provision.alice, alice_h), (&provision.bob, bob_h)] {
            executor.register_user_target(UserEncryptionTarget {
                user_id: target_user.user_id.clone(),
                user_device_state_hash: head_hash,
                user_key_epoch: target_user.user_key_epoch,
                public_key: target_user.user_enc_pk.clone(),
                key_fingerprint: hex_lower(&sha256_bytes(&target_user.user_enc_pk)),
            });
        }

        Self {
            _temp_dir: temp_dir,
            store,
            http,
            ws,
            crypto,
            clock,
            rng,
            engine,
            executor,
            own_chain,
            own_state_hashes,
            recovered_epoch1_secret: epoch1_secret,
            user_id: user.user_id.clone(),
        }
    }

    pub fn drain_sync(&mut self) {
        for _ in 0..64_u32 {
            let report = with_deps!(self, |deps| {
                let step_report = self
                    .engine
                    .step(&mut deps, &mut self.executor, &NOW_ISO)
                    .expect("SyncEngine::step");
                if step_report.realtime_connect_started {
                    self.engine.on_ws_open(&mut deps).expect("on_ws_open");
                }
                step_report
            });
            assert_ne!(
                report.lane_succeeded,
                Some(false),
                "sync lane failed on {:?} (attention={:?})",
                report.executed_lane_key,
                report.primary_attention
            );
            if !report.has_more_work {
                return;
            }
        }
        panic!("drain_sync exceeded 64 ticks");
    }

    pub fn connect_realtime_and_crawl(&mut self) {
        self.engine.request_container_crawl(None);
        self.drain_sync();
        with_deps!(self, |deps| {
            self.engine
                .on_local_tree_hydrated(&mut deps)
                .expect("on_local_tree_hydrated");
        });
        let _ = self.ws.flush();
        let _ = self.poll_ws_until(Duration::from_secs(5), |_effects, raw| {
            raw.contains("known_containers_ack")
        });
    }

    pub fn poll_ws_until<F>(&mut self, timeout: Duration, mut pred: F) -> RealtimeEffects
    where
        F: FnMut(&RealtimeEffects, &str) -> bool,
    {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            match self.ws.try_recv_frame().expect("ws try_recv_frame") {
                WebSocketPoll::Frame(frame) => {
                    let raw = match &frame {
                        tearleads_client::ports::WebSocketFrame::Text(t) => t.clone(),
                        tearleads_client::ports::WebSocketFrame::Binary(b) => {
                            String::from_utf8_lossy(b).into_owned()
                        }
                    };
                    let effects = with_deps!(self, |deps| {
                        self.engine
                            .on_ws_frame(&mut deps, &frame)
                            .expect("on_ws_frame")
                    });
                    if pred(&effects, &raw) {
                        return effects;
                    }
                }
                WebSocketPoll::Pending => thread::sleep(Duration::from_millis(20)),
                WebSocketPoll::Closed => panic!("WebSocket closed unexpectedly while polling"),
            }
        }
        panic!("timed out waiting for expected WebSocket frame");
    }

    pub fn find_local_id(&mut self, document_id: &str) -> String {
        find_document_by_server_id(self.store.db_mut(), APP_KIND, document_id)
            .expect("find_document_by_server_id")
            .expect("document discovered locally")
            .local_id
    }

    pub fn queue_note_edit(
        &mut self,
        local_id: &str,
        document_id: &str,
        new_text: &str,
        forced_update_id: Option<String>,
    ) -> String {
        let doc_peer_id = self
            .executor
            .peer_id_for_document(self.store.db_mut(), APP_KIND, local_id)
            .expect("peer_id_for_document");
        let recon =
            reconstruct_document_from_storage(self.store.db_mut(), APP_KIND, local_id, doc_peer_id)
                .expect("reconstruct doc for edit");
        let before_vv = encode_version_vector(&recon.doc);
        set_document_text(&recon.doc, new_text).expect("set_document_text");
        let bytes = export_updates_since(&recon.doc, Some(&before_vv)).expect("export delta");
        let uid = forced_update_id.unwrap_or_else(|| random_uuid_v4(&mut self.rng).unwrap());
        append_history_updates(
            self.store.db_mut(),
            &[DocumentHistoryUpdate {
                id: format!("local:{uid}"),
                app_kind: APP_KIND.to_owned(),
                local_id: local_id.to_owned(),
                update_data: encode_base64(&bytes),
                created_at: NOW_ISO.clone(),
                state: HistoryUpdateState::QueuedLocal {
                    update_id: uid.clone(),
                    rekey_count: 0,
                    partial: None,
                },
            }],
        )
        .expect("append queued edit");
        self.engine
            .request_document_sync(local_id.to_owned(), document_id.to_owned());
        uid
    }

    pub fn reconstruct_doc(&mut self, local_id: &str) -> LoroDoc {
        let doc_peer_id = self
            .executor
            .peer_id_for_document(self.store.db_mut(), APP_KIND, local_id)
            .expect("peer_id_for_document");
        reconstruct_document_from_storage(self.store.db_mut(), APP_KIND, local_id, doc_peer_id)
            .expect("reconstruct doc")
            .doc
    }

    pub fn read_note_text_and_title(&mut self, local_id: &str) -> (String, String) {
        let doc = self.reconstruct_doc(local_id);
        let proj = get_document_projection(self.store.db_mut(), local_id)
            .expect("get_document_projection")
            .expect("materialized document_projection row");
        (read_document_text(&doc), proj.title)
    }
}

fn pin_and_verify_user_chain(
    storage: &mut tearleads_sqlite::NativeSqliteConnection,
    client: &mut SyncHttpClient<'_, NativeHttpPort, NativeClock>,
    user: &ProvisionedUser,
) -> SyncedUserDeviceChain {
    let pin = fetch_and_pin_user_identity(
        storage,
        client,
        &user.user_id,
        IdentityPinProvenance::Observed,
        &NOW_ISO,
    )
    .expect("fetch_and_pin_user_identity via GET /auth/user-identity/{uid}");
    assert_eq!(
        pin.signing_key_fingerprint,
        hex_lower(&sha256_bytes(&user.root_signing_pk))
    );
    sync_user_device_chain(
        storage,
        client,
        SyncUserDeviceChainParams {
            user_id: &user.user_id,
            root_signing_public_key: &user.root_signing_pk,
            root_recovery_public_key: &user.root_recovery_pk,
            starting_chain: None,
            now_iso: &NOW_ISO,
        },
    )
    .expect("sync_user_device_chain via GET /auth/device-states/{uid}")
}
