//! Builds the signed folders an app world starts with.
//!
//! The app verifies every projection it is served, so these are signed, wrapped
//! and encrypted with the production builders by an enrolled device.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::crypto_kek::{
    compute_container_kek_material_id, derive_container_kek_wrapping_key_pair,
};
use tearleads_engine::sync::crypto_kek_wrap::{
    compute_container_kek_recipient_target_hash, compute_container_key_epoch_hash,
};
use tearleads_engine::sync::document_write::random_uuid_v4;
use tearleads_engine::sync::mutations::{
    AccessEventSignInput, ContainerMutationAuthor, UserEncryptionTarget,
    build_container_key_epoch_json, build_container_parent_wrap, build_container_user_wrap,
    derive_container_manifest_from_state, derive_document_link_set_manifest_from_state,
    sign_access_event,
};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::error::SimError;
use crate::rng::SimRng;
use crate::server_projections::SimSignedProjection;

/// Signs and encrypts as one enrolled device of the world's user.
pub(crate) struct Seeder<'a> {
    pub(crate) rng: &'a mut SimRng,
    pub(crate) author: &'a ContainerMutationAuthor,
    pub(crate) reader: &'a UserEncryptionTarget,
    pub(crate) now_iso: &'a str,
}

/// What an access event is about.
#[derive(Clone, Copy)]
pub(crate) enum SeedObject<'a> {
    Container(&'a str),
    Document(&'a str),
}

/// The first access event of an object, with the manifest it leads to.
pub(crate) struct SignedManifest {
    event_hash: String,
    pub(crate) hash: String,
    /// Event and manifest, as the server serves them.
    pub(crate) bundle: Value,
}

struct ContainerKey {
    secret: [u8; 32],
    public: String,
    epoch_id: String,
}

/// A signed folder, with what its subfolders and documents cite.
#[derive(Debug, Clone)]
pub(crate) struct SeededContainer {
    pub(crate) id: String,
    pub(crate) parent_id: Option<String>,
    pub(crate) metadata_document_id: String,
    pub(crate) manifest_hash: String,
    pub(crate) key_epoch_id: String,
    pub(crate) key_public: String,
    key_epoch_hash: String,
    pub(crate) signed: SimSignedProjection,
}

impl SeededContainer {
    /// Field of the writer projection that lists one entry per path member.
    pub(crate) fn path_field(&self, field: &str) -> Vec<Value> {
        self.signed
            .projection
            .get(field)
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    }

    /// Manifests of the folder and its ancestors, as an event cites them.
    pub(crate) fn cited_path(&self) -> Vec<String> {
        let mut hashes: Vec<String> = self
            .path_field("path")
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        hashes.sort();
        hashes
    }
}

impl Seeder<'_> {
    /// Signs the event that creates `object`. `state` holds the fields of its
    /// manifest that are its own.
    pub(crate) fn sign_manifest(
        &mut self,
        object: SeedObject<'_>,
        body: &Value,
        cited: &[String],
        state: &Value,
    ) -> Result<SignedManifest, SimError> {
        let (object_kind, object_id) = match object {
            SeedObject::Container(id) => ("container", id),
            SeedObject::Document(id) => ("document", id),
        };
        let event_id = random_uuid_v4(self.rng)?;
        let event = sign_access_event(
            self.rng,
            &AccessEventSignInput {
                object_kind,
                object_id,
                organization_id: &self.author.organization_id,
                event_type: body
                    .get("eventType")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
                previous_manifest_hash: None,
                dependency_manifest_hashes: cited,
                body,
                event_id: &event_id,
                signed_at: self.now_iso,
            },
            self.author,
        )?;
        let state = with_fields(
            state,
            &json!({
                "version": 1,
                "organizationId": self.author.organization_id,
                "epoch": 1,
                "previousManifestHash": Value::Null,
                "eventHash": event.event_hash,
            }),
        );
        let manifest = match object {
            SeedObject::Container(_) => derive_container_manifest_from_state(&state)?,
            SeedObject::Document(_) => derive_document_link_set_manifest_from_state(&state)?,
        };
        let bundle = to_served_access_manifest_bundle(&json!({
            "event": { "body": body, "event": event.event, "eventHash": event.event_hash },
            "manifest": manifest.manifest,
            "manifestHash": manifest.manifest_hash,
            "state": manifest.state,
        }))?;
        Ok(SignedManifest {
            event_hash: event.event_hash,
            hash: manifest.manifest_hash,
            bundle,
        })
    }

    /// Creates a folder the user administers, below `parent` if there is one.
    pub(crate) fn container(
        &mut self,
        parent: Option<&SeededContainer>,
    ) -> Result<SeededContainer, SimError> {
        let id = random_uuid_v4(self.rng)?;
        let metadata_document_id = random_uuid_v4(self.rng)?;
        let key = self.container_key(&id)?;
        let parent_id = parent.map(|parent| parent.id.clone());
        let parent_hash = parent.map(|parent| parent.manifest_hash.clone());
        // The event and the state it leads to share these fields.
        let shared = json!({
            "parentContainerId": parent_id,
            "parentManifestHash": parent_hash,
            "metadataDocumentId": metadata_document_id,
            "systemSlot": Value::Null,
            "containerKeyEpochId": key.epoch_id,
            "containerKeyPublicKey": key.public,
            "directGrants": [{
                "subjectType": "user",
                "subjectId": self.author.signer_user_id,
                "accessLevel": "admin",
            }],
            "referencedPrincipalHeads": [],
            "referencedUserDeviceHeads": [self.reader.referenced_user_device_head_json()],
        });
        let cited: Vec<String> = parent_hash.into_iter().collect();
        let manifest = self.sign_manifest(
            SeedObject::Container(&id),
            &with_fields(&shared, &json!({ "eventType": "container.create" })),
            &cited,
            &with_fields(&shared, &json!({ "containerId": id })),
        )?;
        let (kek, key_epoch_hash) = self.container_kek(&id, parent, &key, &manifest)?;

        let mut path = parent.map_or_else(Vec::new, |parent| parent.path_field("path"));
        path.push(json!(manifest.hash));
        let mut keks = parent.map_or_else(Vec::new, |parent| parent.path_field("containerKeks"));
        keks.push(kek);
        let mut bundles = parent.map_or_else(BTreeMap::new, |parent| parent.signed.bundles.clone());
        bundles.insert(manifest.hash.clone(), manifest.bundle);
        Ok(SeededContainer {
            signed: SimSignedProjection {
                organization_id: self.author.organization_id.clone(),
                projection: json!({
                    "containerId": id,
                    "organizationId": self.author.organization_id,
                    "parentContainerId": parent_id,
                    "metadataDocumentId": metadata_document_id,
                    "path": path,
                    "containerKeks": keks,
                }),
                bundles,
            },
            id,
            parent_id,
            metadata_document_id,
            manifest_hash: manifest.hash,
            key_epoch_id: key.epoch_id,
            key_public: key.public,
            key_epoch_hash,
        })
    }

    fn container_key(&mut self, id: &str) -> Result<ContainerKey, SimError> {
        let mut secret = [0_u8; 32];
        tearleads_client::ports::RngPort::fill_bytes(self.rng, &mut secret)?;
        let pair = derive_container_kek_wrapping_key_pair(id, &secret)?;
        Ok(ContainerKey {
            public: encode_canonical_base64(&pair.public_key),
            epoch_id: compute_container_kek_material_id(id, 1, &secret)?,
            secret,
        })
    }

    /// Wraps a folder's key for its parent and for the user, and returns the
    /// entry of the writer projection with the hash of the key epoch.
    fn container_kek(
        &mut self,
        id: &str,
        parent: Option<&SeededContainer>,
        key: &ContainerKey,
        manifest: &SignedManifest,
    ) -> Result<(Value, String), SimError> {
        let key_epoch = build_container_key_epoch_json(
            id,
            &key.epoch_id,
            1,
            &manifest.hash,
            &manifest.event_hash,
            parent.map(|parent| parent.key_epoch_id.as_str()),
        );
        let key_epoch_hash = compute_container_key_epoch_hash(&key_epoch)?;
        let mut wraps = Vec::new();
        let mut targets = Vec::new();
        if let Some(parent) = parent {
            let (wrap, target) = build_container_parent_wrap(
                self.rng,
                &key.epoch_id,
                &manifest.hash,
                &tearleads_engine::sync::mutations::ParentContainerWrapTarget {
                    container_id: &parent.id,
                    key_epoch_id: &parent.key_epoch_id,
                    key_epoch_hash: &parent.key_epoch_hash,
                    public_key_b64: &parent.key_public,
                },
                &key.secret,
            )?;
            wraps.push(wrap);
            targets.push(target);
        }
        let (wrap, _, target) = build_container_user_wrap(
            self.rng,
            &key.epoch_id,
            &manifest.hash,
            self.reader,
            &key.secret,
        )?;
        wraps.push(wrap);
        targets.push(target);
        let targets = Value::Array(targets);
        let kek = json!({
            "containerId": id,
            "accessManifestHash": manifest.hash,
            "containerKeyEpoch": 1,
            "containerKeyEpochId": key.epoch_id,
            "containerManifestHistory": [],
            "keyEpoch": key_epoch,
            "keyEpochHash": key_epoch_hash,
            "keyring": Value::Null,
            "keyTargetHash": compute_container_kek_recipient_target_hash(&targets)?,
            "parentContainerKeyEpochId": parent.map(|parent| parent.key_epoch_id.clone()),
            "recipientTargets": targets,
            "wraps": wraps,
        });
        Ok((kek, key_epoch_hash))
    }
}

/// `base` with the fields of `more` added.
fn with_fields(base: &Value, more: &Value) -> Value {
    let mut fields = base.as_object().cloned().unwrap_or_default();
    fields.extend(more.as_object().cloned().unwrap_or_default());
    Value::Object(fields)
}
