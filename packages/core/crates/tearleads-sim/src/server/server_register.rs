//! `POST /auth/register` for [`SimServer`]: a user, their first device, and
//! their personal organization with its signed policies, folders, and documents.
//! As in the real API, all of it is stored or none of it.

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::auth::register::{LEGAL_TERMS_OUTDATED_ERROR_CODE, LEGAL_TERMS_VERSION};
use tearleads_engine::sync::{SyncError, hex_lower};

use crate::server_account::commit_device_state;
use crate::server_http::json_response;
use crate::server_mutations_container_create::create_container_with_metadata;
use crate::server_mutations_doc_create::create_and_store_document;
use crate::server_org_read_model::{SimOrgDirectoryUser, SimOrgReadModel, SimPolicyVersion};
use crate::server_projections::SimRequestActor;
use crate::server_refusals::refusal;
use crate::server_types::SimServer;

fn text<'a>(body: &'a Value, pointer: &str) -> Result<&'a str, HttpResponse> {
    body.pointer(pointer)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| refusal(400, &format!("missing {pointer}")))
}

fn key(body: &Value, pointer: &str) -> Result<Vec<u8>, HttpResponse> {
    decode_canonical_base64(text(body, pointer)?)
        .ok_or_else(|| refusal(400, &format!("invalid {pointer}")))
}

/// Answers `POST /auth/register`.
pub(crate) fn handle_register(
    srv: &mut SimServer,
    device_id: &str,
    body: &Value,
    now_iso: &str,
) -> HttpResponse {
    let snapshot = srv.snapshot_mutation_state();
    let documents = srv.documents.clone();
    match register(srv, device_id, body, now_iso) {
        Ok(answer) => json_response(200, &answer),
        Err((refused, stored)) => {
            if let Some(Stored {
                user_id,
                organization_id,
            }) = stored
            {
                srv.restore_mutation_state(snapshot);
                srv.documents = documents;
                srv.accounts.remove(&user_id);
                srv.org_read_models.remove(&organization_id);
                let owned = |owner: &String| *owner == user_id;
                let keys: Vec<String> = srv
                    .user_by_fingerprint
                    .iter()
                    .filter(|(_, owner)| owned(owner))
                    .map(|(fingerprint, _)| fingerprint.clone())
                    .collect();
                for fingerprint in keys {
                    srv.revoke_signing_key(&fingerprint);
                }
            }
            refused
        }
    }
}

/// What a registration that fails later has to take back.
struct Stored {
    user_id: String,
    organization_id: String,
}

fn register(
    srv: &mut SimServer,
    device_id: &str,
    body: &Value,
    now_iso: &str,
) -> Result<Value, (HttpResponse, Option<Stored>)> {
    let early = |refused: HttpResponse| (refused, None);
    if text(body, "/acceptedLegalTermsVersion").map_err(early)? != LEGAL_TERMS_VERSION {
        let outdated = json!({
            "code": LEGAL_TERMS_OUTDATED_ERROR_CODE,
            "error": "The accepted legal terms are out of date",
        });
        return Err(early(json_response(409, &outdated)));
    }
    let signing_key = key(body, "/signingPublicKey").map_err(early)?;
    let recovery_key = key(body, "/encapsulationPublicKey").map_err(early)?;
    let fingerprint = hex_lower(&sha256_bytes(&signing_key));
    let user_id = text(body, "/userId").map_err(early)?;
    let organization_id = text(body, "/organizationId").map_err(early)?;
    if srv.user_by_fingerprint.contains_key(&fingerprint) || srv.accounts.contains_key(user_id) {
        return Err(early(refusal(409, "Key already exists, try logging in")));
    }
    let device_keys = body
        .pointer("/initialUserDeviceState/link/addedDeviceKeys")
        .and_then(Value::as_array);
    for device in device_keys.into_iter().flatten() {
        let claimed = hex_lower(&sha256_bytes(
            &key(device, "/signingPublicKey").map_err(early)?,
        ));
        if claimed == fingerprint || srv.user_by_fingerprint.contains_key(&claimed) {
            let taken = "A device signing key in initialUserDeviceState is already registered";
            return Err(early(refusal(400, taken)));
        }
    }
    if srv.org_read_models.contains_key(organization_id) {
        // The real API has no answer for this: its insert fails.
        return Err(early(refusal(500, "Internal Server Error")));
    }

    let stored = |refused: HttpResponse| {
        let taken_back = Stored {
            user_id: user_id.to_owned(),
            organization_id: organization_id.to_owned(),
        };
        (refused, Some(taken_back))
    };
    srv.register_account(user_id, organization_id, &signing_key, None, &recovery_key)
        .map_err(|error| stored(refusal(400, &error.to_string())))?;
    if let Some(identity) = srv
        .accounts
        .get_mut(user_id)
        .and_then(|account| account.identity.as_object_mut())
    {
        let proof = body.get("rootIdentityPop").cloned().unwrap_or(Value::Null);
        identity.insert("rootIdentityPop".to_owned(), proof);
    }
    let committed = commit_device_state(
        srv,
        user_id,
        body.get("initialUserDeviceState").unwrap_or(&Value::Null),
    );
    if committed.status != 200 {
        return Err(stored(committed));
    }
    let organization = founding_organization(srv, body, &fingerprint, &recovery_key, now_iso)
        .map_err(|error| stored(refusal(400, &error.to_string())))?;
    let read_model = organization.snapshot_json(user_id);
    srv.org_read_models
        .insert(organization_id.to_owned(), organization);

    let actor = SimRequestActor {
        device_id,
        authed_user: user_id,
    };
    let acks = create_folders(srv, actor, body, now_iso).map_err(stored)?;

    let challenge = format!("{:064x}", srv.alloc_seq());
    srv.pending_auth_challenges
        .insert(fingerprint, challenge.clone());
    let pointer = |path: &str| body.pointer(path).cloned().unwrap_or(Value::Null);
    Ok(json!({
        "userId": user_id,
        "organizationId": organization_id,
        "rootContainerId": pointer("/rootContainerId"),
        "rootBundleDigest": acks.root_bundle_digest,
        "rootMetadataDocumentId": pointer("/initialRootContainer/body/metadataDocumentId"),
        "organizationMetadataContainerId":
            pointer("/initialOrganizationMetadataContainer/container/event/objectId"),
        "committedCoreMetadataUpdateIds": acks.folder_names,
        "committedProfileUpdateIds": acks.profiles,
        "systemContainers": acks.system_folders,
        "commitLsn": srv.current_lsn(),
        "commitLsnMode": "tracked",
        "readModel": read_model,
        "challenge": challenge,
    }))
}

/// The founder's directory entry and the three signed policies of the request.
fn founding_organization(
    srv: &SimServer,
    body: &Value,
    fingerprint: &str,
    recovery_key: &[u8],
    now_iso: &str,
) -> Result<SimOrgReadModel, SyncError> {
    let field = |pointer: &str| {
        body.pointer(pointer)
            .ok_or_else(|| SyncError::Protocol(format!("missing {pointer}")))
    };
    let string = |pointer: &str| {
        field(pointer)?
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| SyncError::Protocol(format!("invalid {pointer}")))
    };
    let policy =
        |pointer: &str| Ok::<_, SyncError>(vec![SimPolicyVersion::from_request(field(pointer)?)?]);
    let user_id = string("/userId")?;
    let (_, state_hash) = srv
        .account_chain_head(&user_id)
        .ok_or_else(|| SyncError::protocol("no device chain"))?;
    let encryption_key = string("/initialUserDeviceState/link/userEncryptionPublicKey")?;
    Ok(SimOrgReadModel {
        organization_id: string("/organizationId")?,
        directory_users: vec![SimOrgDirectoryUser {
            user_id: user_id.clone(),
            signing_key_fingerprint: fingerprint.to_owned(),
            encapsulation_key_fingerprint: hex_lower(&sha256_bytes(recovery_key)),
            is_personal_owner: true,
            user_key_epoch: 1,
            user_device_state_hash: state_hash,
            encryption_public_key: decode_canonical_base64(&encryption_key)
                .ok_or_else(|| SyncError::protocol("invalid user encryption key"))?,
        }],
        user_id,
        admin_versions: policy("/initialAdminGroup/initialGroupPolicy")?,
        member_versions: policy("/initialMemberGroup/initialGroupPolicy")?,
        org_versions: policy("/initialOrganizationPolicy")?,
        cursor_seq: 1,
        now_iso: now_iso.to_owned(),
    })
}

/// What the answer says about the folders and documents it created.
#[derive(Default)]
struct FolderAcks {
    root_bundle_digest: Value,
    folder_names: Vec<Value>,
    profiles: Vec<Value>,
    system_folders: Vec<Value>,
}

fn create_folders(
    srv: &mut SimServer,
    actor: SimRequestActor<'_>,
    body: &Value,
    now_iso: &str,
) -> Result<FolderAcks, HttpResponse> {
    let accepted = |ack: &Value| {
        ack.pointer("/initialSync/acceptedOutgoingUpdateIds")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
    };
    let name_updates = |ack: &Value| {
        ack.get("metadataDocument")
            .map(accepted)
            .unwrap_or_default()
    };
    let field = |name: &str| body.get(name).unwrap_or(&Value::Null);
    let mut acks = FolderAcks::default();

    // The root comes as two requests, which the folder route takes as one.
    let root_name = field("initialRootMetadataDocument");
    let root = json!({
        "container": field("initialRootContainer"),
        "metadataDocument": root_name,
        "initialMetadataSync": root_name.get("initialSync").unwrap_or(&Value::Null),
    });
    let ack = create_container_with_metadata(srv, actor, &root, true, now_iso)?;
    let digest = ack.pointer("/container/bundleDigest");
    acks.root_bundle_digest = digest.cloned().unwrap_or_default();
    acks.folder_names.extend(name_updates(&ack));

    for (folder, profile) in [
        (
            "initialOrganizationMetadataContainer",
            "initialOrganizationProfileDocument",
        ),
        (
            "initialRosterProfileContainer",
            "initialRosterProfileDocument",
        ),
    ] {
        let ack = create_container_with_metadata(srv, actor, field(folder), false, now_iso)?;
        acks.folder_names.extend(name_updates(&ack));
        let request = field(profile);
        let updates = request
            .pointer("/initialSync/outgoingUpdates")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let ack = create_and_store_document(
            srv,
            actor.device_id,
            actor.authed_user,
            request,
            None,
            &updates,
            now_iso,
        )?;
        acks.profiles.extend(accepted(&ack));
    }
    let system_folders = field("initialSystemContainers").as_array();
    for folder in system_folders.into_iter().flatten() {
        let ack = create_container_with_metadata(srv, actor, folder, false, now_iso)?;
        acks.folder_names.extend(name_updates(&ack));
        acks.system_folders.push(ack);
    }
    Ok(acks)
}
