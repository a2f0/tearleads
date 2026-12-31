//! Changes to the user's devices past the limits that keep room for the root key. A
//! stolen device could use up the rest, and the root key has to be able to remove it.

use tearleads_client::ports::{HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::device::progress::{ChainDevice, HeldSigningKey};
use tearleads_core::keying::limits::MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES;
use tearleads_core::pqc::{ML_DSA87_PUBLIC_KEY_BYTES, ml_kem1024_keygen};
use tearleads_engine::auth::device_enrollment::{
    RootKeyMaterial, VerifiedDeviceChainSnapshot, fetch_optional_verified_device_chain,
};
use tearleads_engine::auth::device_keys::{
    AuthorDeviceStateInput, AuthoredDeviceSpec, DevicePublicKeys, DeviceStateSigner,
    author_user_device_state,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::sync::http::{SessionContext, SyncHttpClient};

use super::*;
use crate::host_bridge::{FixedClock, HostRng};

const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

/// The test server, without an install in between.
struct DirectHttp<'a>(&'a mut MockAuthServer);

impl HttpPort for DirectHttp<'_> {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        let is_put = matches!(request.method, HttpMethod::Put);
        let body = serde_json::from_slice(&request.body).unwrap_or(Value::Null);
        let method = if is_put { "PUT" } else { "GET" };
        let (status, answer) = self.0.handle(method, &request.url, &body);
        Ok(HttpResponse {
            status,
            headers: Vec::new(),
            body: serde_json::to_vec(&answer).unwrap(),
        })
    }
}

/// A device that is only listed. Nobody holds its keys.
struct ListedDevice {
    id: String,
    signing_public_key: Vec<u8>,
    encapsulation_public_key: Vec<u8>,
}

impl ListedDevice {
    fn new(number: usize, encapsulation_public_key: &[u8]) -> Self {
        let number = u32::try_from(number).unwrap();
        let mut signing_public_key = vec![0; ML_DSA87_PUBLIC_KEY_BYTES];
        signing_public_key[..4].copy_from_slice(&number.to_be_bytes());
        // The end of an encapsulation key is a seed, so any bytes will do.
        let mut encapsulation_public_key = encapsulation_public_key.to_vec();
        let seed_at = encapsulation_public_key.len() - 4;
        encapsulation_public_key[seed_at..].copy_from_slice(&number.to_be_bytes());
        Self {
            id: format!("{number:08x}-0000-4000-8000-000000000000"),
            signing_public_key,
            encapsulation_public_key,
        }
    }

    fn public_keys(&self) -> DevicePublicKeys {
        DevicePublicKeys {
            signing_public_key: self.signing_public_key.clone(),
            encapsulation_public_key: self.encapsulation_public_key.clone(),
        }
    }

    fn entry(&self) -> ChainDevice {
        ChainDevice {
            device_id: self.id.clone(),
            signing_key_fingerprint: hex_lower(&sha256_bytes(&self.signing_public_key)),
            encapsulation_key_fingerprint: hex_lower(&sha256_bytes(&self.encapsulation_public_key)),
            added_at: NOW_ISO.to_owned(),
            active: true,
            signing_public_key: HeldSigningKey::Bytes(self.signing_public_key.clone()),
        }
    }

    fn spec(&self) -> AuthoredDeviceSpec<'_> {
        AuthoredDeviceSpec {
            device_id: &self.id,
            signing_public_key: &self.signing_public_key,
            encapsulation_public_key: &self.encapsulation_public_key,
            label: None,
            descriptor: None,
        }
    }
}

/// Reads the user's devices from `server`, as an app that has `host` does.
fn read_chain(
    host: &NativeCallbackHost,
    server: &mut MockAuthServer,
    root: &RootKeyMaterial,
) -> VerifiedDeviceChainSnapshot {
    let clock = FixedClock(1_775_044_800_000);
    let mut http = DirectHttp(server);
    let mut client = SyncHttpClient::new("https://api.tearleads.test", &mut http, &clock).unwrap();
    let session = SessionContext {
        user_id: TEST_USER_ID.to_owned(),
        token: "tok".to_owned(),
        issued_at_ms: clock.0,
        login_ws_ticket: None,
    };
    client.set_session(session).unwrap();
    let chain = fetch_optional_verified_device_chain(
        &mut HostStoragePort::new(host),
        &mut client,
        TEST_USER_ID,
        &root.signing_public_key,
        &root.recovery_public_key,
        NOW_ISO,
    );
    chain.unwrap().unwrap()
}

/// Lets the root key add devices and remove them again, `removed` first, until the
/// chain has listed `lifetime` of them. `newest` belongs to the last that enrolled.
/// Reading such a chain takes a second here, so it is read once and then kept up.
fn fill_chain(
    server: &mut MockAuthServer,
    keys: &RootKeys,
    newest: &NativeCallbackHost,
    removed: String,
    lifetime: usize,
) {
    let root = keys.to_material();
    let mut rng = HostRng::new(newest);
    let mut known = read_chain(newest, server, &root);
    let (public_key, _) = ml_kem1024_keygen(&[0x43; 64]).unwrap();
    let sealed = enrollment(newest).key_epoch_secrets;
    let opened = decode_key_epoch_secrets(&sealed).unwrap();
    let mut secrets: Vec<[u8; 32]> = opened.iter().map(|secret| **secret).collect();
    let mut leaving = vec![removed];
    while !leaving.is_empty() {
        let listed = known.chain.devices.len();
        // Two more are in use, of the 32 that a user can have at a time.
        let added: Vec<ListedDevice> = (listed..lifetime.min(listed + 30))
            .map(|number| ListedDevice::new(number, &public_key))
            .collect();
        secrets.push([u8::try_from(secrets.len()).unwrap(); 32]);
        let authored = author_user_device_state(
            &PureRustBulkCrypto,
            &mut rng,
            &AuthorDeviceStateInput {
                user_id: TEST_USER_ID,
                root_signing_public_key: &root.signing_public_key,
                root_recovery_public_key: &root.recovery_public_key,
                previous: Some(known.as_previous_context()),
                add_devices: &added.iter().map(ListedDevice::spec).collect::<Vec<_>>(),
                remove_device_ids: &leaving.iter().map(String::as_str).collect::<Vec<_>>(),
                update_device_labels: &StringMap::new(),
                update_device_descriptors: &StringMap::new(),
                key_epoch_secrets: &secrets,
                signer: DeviceStateSigner::Root {
                    signing_secret_key: &root.signing_secret_key,
                },
                signed_at: NOW_ISO,
            },
        )
        .unwrap();
        let _ = server.handle("PUT", "/auth/device-state", &authored.bundle_json);
        for device in &mut known.chain.devices {
            device.active &= !leaving.contains(&device.device_id);
        }
        for device in &added {
            known.chain.devices.push(device.entry());
            let _ = known
                .device_public_keys
                .insert(device.id.clone(), device.public_keys());
        }
        let head = authored.head_state;
        let key_fingerprint = &head.user_encryption_key_fingerprint;
        known.chain.head_version = head.version;
        known.chain.head_key_epoch = head.key_epoch;
        known.chain.head_state_hash = Some(authored.state_hash);
        known
            .chain
            .head_user_encryption_key_fingerprint
            .clone_from(key_fingerprint);
        known
            .chain
            .key_epoch_fingerprints
            .push(key_fingerprint.clone());
        known.head_state = head;
        leaving = added.into_iter().map(|device| device.id).collect();
    }
}

#[test]
fn past_the_limit_of_devices_the_offered_root_key_signs_for_an_active_device() {
    let (mut server, keys) = setup();
    let mut laptop = Install::from(enroll_root(&mut server, &keys));
    let mut tablet = Install::from(enroll_root(&mut server, &keys));
    let (phone, _) = enroll_root(&mut server, &keys);
    let phone_id = enrollment(&phone).device_id;
    let tablet_id = enrollment(&tablet.host).device_id;
    let past_limit = usize::try_from(MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES).unwrap() + 1;
    fill_chain(&mut server, &keys, &phone, tablet_id, past_limit);

    // The tablet was removed, so its root key opens nothing.
    tablet.expect_finds_removal(&mut server, &keys, &["removeDevice"], &phone_id);

    let (_, result) = laptop.ask(&mut server, &keys, Offer::Root, "removeDevice", &phone_id);
    assert_eq!(result["ok"], true, "{result}");
    assert_eq!(last_signer(&server), Value::Null);
}
