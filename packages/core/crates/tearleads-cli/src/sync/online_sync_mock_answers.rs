//! The answers to sync requests that the mock APIs of the CLI tests share.

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};
use tearleads_engine::sync::projections_wire::to_served_access_manifest_bundle;

use crate::mock_http::{
    MockAccount, MockRequest, has_signed_challenge, sign_in_answer, sign_in_fingerprint,
};
use crate::online_sync_mock_crypto::{
    BuiltContainer, CTR_ROOT, CryptoFixture, NOW, ORG_PAUSED, ORG_PERSONAL, ORG_TEAM, USER_ID,
};

/// What a mock API checks a sign-in against, and the token it gives out.
pub(crate) struct MockSignIn {
    pub(crate) origin: String,
    pub(crate) challenge_hex: String,
    pub(crate) token: &'static str,
}

/// Answers the requests of a sign-in, and those of a signed-in device about its
/// account and keys.
pub(crate) fn answer_account_request(
    request: &MockRequest,
    fx: &CryptoFixture,
    sign_in: &MockSignIn,
) -> Option<(u16, Value)> {
    let signed_in = request.token == sign_in.token;
    let head = || json!({ "version": 1, "stateHash": fx.device_state_hash });
    match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/auth/challenge") => Some((200, json!({ "challenge": sign_in.challenge_hex }))),
        ("POST", "/auth/verify") => {
            let account = MockAccount {
                token: sign_in.token,
                user_id: USER_ID,
                organization_id: ORG_PERSONAL,
                root_container_id: CTR_ROOT,
            };
            let verified = sign_in_fingerprint(&request.body) == fx.root_sign_fp
                && has_signed_challenge(
                    &request.body,
                    &sign_in.origin,
                    &sign_in.challenge_hex,
                    &fx.root_sign_pk,
                );
            Some(sign_in_answer(verified.then_some(&account)))
        }
        ("GET", "/organization-memberships") if signed_in => Some((200, memberships_payload())),
        ("GET", "/auth/device-state/keys") if signed_in => Some((
            200,
            json!({
                "head": head(),
                "keyEnvelopes": fx.device_key_envelopes,
                "sealedUserKeyring": Value::Null,
            }),
        )),
        ("GET", path) if signed_in && path == format!("/auth/device-states/{USER_ID}") => {
            Some((200, json!({ "head": head(), "links": [fx.device_link_v1] })))
        }
        _ => None,
    }
}

fn memberships_payload() -> Value {
    json!({
        "memberships": [
            {
                "organizationId": ORG_PERSONAL, "name": "Personal",
                "isPersonalOrganizationOwner": true,
                "syncPaused": false, "leaveRequestedAt": Value::Null,
            },
            {
                "organizationId": ORG_TEAM, "name": "Team",
                "isPersonalOrganizationOwner": false,
                "syncPaused": false, "leaveRequestedAt": Value::Null,
            },
            {
                "organizationId": ORG_PAUSED, "name": "Paused Org",
                "isPersonalOrganizationOwner": false,
                "syncPaused": true, "leaveRequestedAt": Value::Null,
            },
        ]
    })
}

/// The document that a request for `/documents/{id}/{action}` names.
pub(crate) fn document_of_path<'a>(path: &'a str, action: &str) -> Option<&'a str> {
    path.strip_prefix("/documents/")?
        .strip_suffix(action)?
        .strip_suffix('/')
}

fn texts<'a>(body: &'a Value, field: &str) -> impl Iterator<Item = &'a str> {
    body.get(field)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn answer_lanes(body: &Value, answer: impl Fn(&str, &Value) -> Value) -> Value {
    let lanes = body.get("lanes").and_then(Value::as_array);
    let results: Vec<Value> = lanes
        .into_iter()
        .flatten()
        .map(|lane| {
            let lane_id = lane.get("laneId").and_then(Value::as_str).unwrap_or("");
            answer(lane_id, lane)
        })
        .collect();
    json!({ "results": results })
}

/// A folder in a listing of its parent.
pub(crate) fn mock_parent_lane_item(
    id: &str,
    org_id: &str,
    parent_id: Option<&str>,
    meta_doc_id: &str,
) -> Value {
    json!({
        "id": id, "organizationId": org_id, "parentId": parent_id,
        "systemSlot": Value::Null, "metadataDocumentId": meta_doc_id,
        "effectiveAccessLevel": "admin", "restorationId": Value::Null,
        "createdAt": NOW, "updatedAt": NOW,
    })
}

pub(crate) fn mock_lane_page_result(lane_id: &str, items: &[Value], with_watermark: bool) -> Value {
    let next_watermark = if with_watermark {
        items
            .last()
            .and_then(|item| item.get("id").and_then(Value::as_str))
            .map_or(Value::Null, |id| json!({ "id": id, "updatedAt": NOW }))
    } else {
        Value::Null
    };
    json!({
        "laneId": lane_id,
        "page": {
            "items": items, "tombstones": [], "hasMore": false,
            "nextWatermark": next_watermark,
        }
    })
}

/// Lists the subfolders of each parent in `body`. `folders_in` gives them in full.
pub(crate) fn answer_parent_lanes(
    body: &Value,
    with_watermark: bool,
    folders_in: impl Fn(Option<&str>) -> Vec<Value>,
) -> Value {
    const IDS_ONLY_FIELDS: [&str; 5] = [
        "id",
        "organizationId",
        "parentId",
        "systemSlot",
        "effectiveAccessLevel",
    ];
    answer_lanes(body, |lane_id, lane| {
        let items = folders_in(lane.get("parentId").and_then(Value::as_str));
        if lane.get("idsOnly").and_then(Value::as_bool) != Some(true) {
            return mock_lane_page_result(lane_id, &items, with_watermark);
        }
        let items: Vec<Value> = items
            .iter()
            .map(|item| {
                IDS_ONLY_FIELDS
                    .iter()
                    .filter_map(|field| Some(((*field).to_owned(), item.get(field)?.clone())))
                    .collect::<Map<_, _>>()
                    .into()
            })
            .collect();
        json!({
            "laneId": lane_id,
            "idsPage": { "items": items, "hasMore": false, "nextWatermark": Value::Null },
        })
    })
}

/// A document in a listing of one of its folders.
pub(crate) fn mock_document_lane_item(
    id: &str,
    manifest_hash: &str,
    access_epoch: u64,
    linked_container_ids: &[String],
    update_count: usize,
) -> Value {
    json!({
        "id": id,
        "currentAccessEpoch": access_epoch,
        "currentAccessStateHash": manifest_hash,
        "effectiveAccessLevel": "admin",
        "linkedContainerIds": linked_container_ids,
        "updateCount": update_count,
        "createdAt": NOW,
        "updatedAt": NOW,
    })
}

/// Lists the documents of each folder in `body`.
pub(crate) fn answer_document_lanes(
    body: &Value,
    with_watermark: bool,
    documents_in: impl Fn(&str) -> Vec<Value>,
) -> Value {
    answer_lanes(body, |lane_id, lane| {
        let folder = lane.get("containerId").and_then(Value::as_str);
        mock_lane_page_result(lane_id, &documents_in(folder.unwrap_or("")), with_watermark)
    })
}

/// A folder that a mock API serves.
pub(crate) trait ServedFolder {
    fn parent_id(&self) -> Option<&str>;
    fn organization_id(&self) -> &str;
    fn manifest_bundle(&self) -> &Value;
    fn key_level(&self) -> &Value;
}

impl ServedFolder for BuiltContainer {
    fn parent_id(&self) -> Option<&str> {
        self.parent_id.as_deref()
    }

    fn organization_id(&self) -> &str {
        &self.org_id
    }

    fn manifest_bundle(&self) -> &Value {
        &self.bundle
    }

    fn key_level(&self) -> &Value {
        &self.kek_level
    }
}

/// The folders on the path to `id`, from the top one down.
pub(crate) fn folder_chain<'a, F: ServedFolder>(
    folders: &'a BTreeMap<String, F>,
    id: &str,
) -> Vec<&'a F> {
    let mut out = Vec::new();
    let mut cur = folders.get(id);
    while let Some(folder) = cur {
        out.push(folder);
        cur = folder.parent_id().and_then(|parent| folders.get(parent));
    }
    out.reverse();
    out
}

/// A document's signed head, its key and who can open it.
pub(crate) struct ServedDocument<'a> {
    pub(crate) id: &'a str,
    pub(crate) bundle: &'a Value,
    /// The heads before this one.
    pub(crate) history: &'a [Value],
    pub(crate) kek_targets: &'a Value,
    pub(crate) content_key_bundle: &'a Value,
}

/// Collects the signed bundles that an answer's projections refer to by their hashes.
#[derive(Default)]
pub(crate) struct ServedBundles(Map<String, Value>);

impl ServedBundles {
    /// Serves `bundle`, and returns its hash.
    fn cite(&mut self, bundle: &Value) -> Value {
        let hash = bundle.get("manifestHash").cloned().unwrap_or(Value::Null);
        if let Some(h) = hash.as_str()
            && let Ok(served) = to_served_access_manifest_bundle(bundle)
        {
            let _ = self.0.insert(h.to_owned(), served);
        }
        hash
    }

    /// The path to a folder and the keys on it.
    pub(crate) fn folder<F: ServedFolder>(&mut self, id: &str, chain: &[&F]) -> Value {
        let path: Vec<Value> = chain
            .iter()
            .map(|folder| self.cite(folder.manifest_bundle()))
            .collect();
        let keks: Vec<&Value> = chain.iter().map(|folder| folder.key_level()).collect();
        json!({
            "containerId": id,
            "organizationId": chain.last().map(|folder| folder.organization_id()),
            "path": path,
            "containerKeks": keks,
        })
    }

    pub(crate) fn document(&mut self, document: &ServedDocument<'_>) -> Map<String, Value> {
        let history: Vec<Value> = document
            .history
            .iter()
            .map(|bundle| self.cite(bundle))
            .collect();
        [
            ("documentId", json!(document.id)),
            ("documentManifest", self.cite(document.bundle)),
            ("documentManifestHistory", history.into()),
            ("documentContainerManifestHistory", json!([])),
            ("documentManifestContainerPaths", json!([])),
            ("documentKekTargets", document.kek_targets.clone()),
            ("contentKeyBundle", document.content_key_bundle.clone()),
        ]
        .into_iter()
        .map(|(field, value)| (field.to_owned(), value))
        .collect()
    }
}

pub(crate) fn empty_policy_evidence() -> Value {
    json!({
        ORG_PERSONAL: { "policyStates": [], "organizationPayloads": [] },
        ORG_TEAM: { "policyStates": [], "organizationPayloads": [] },
    })
}

/// Answers a projections query with what `project` gives for each of the ids in
/// `body`. An id that it does not know is left out.
pub(crate) fn answer_projections(
    body: &Value,
    ids_field: &str,
    mut project: impl FnMut(&str, &mut ServedBundles) -> Option<Value>,
) -> Value {
    let mut bundles = ServedBundles::default();
    let results: Vec<Value> = texts(body, ids_field)
        .filter_map(|id| project(id, &mut bundles))
        .collect();
    json!({
        "bundles": bundles.0,
        "omittedBundles": [],
        "policyEvidenceByOrganization": empty_policy_evidence(),
        "results": results,
    })
}

/// A folder's projection, with the one of its name document if that is served.
pub(crate) fn project_folder<F: ServedFolder>(
    bundles: &mut ServedBundles,
    id: &str,
    chain: &[&F],
    name_document: Option<&ServedDocument<'_>>,
) -> Value {
    json!({
        "containerId": id,
        "projection": bundles.folder(id, chain),
        "metadataDocument": name_document.map(|document| bundles.document(document)),
    })
}

/// A document's projection, with the paths of the folders it is in.
pub(crate) fn project_document<'f, F: ServedFolder + 'f>(
    bundles: &mut ServedBundles,
    organization_id: &str,
    document: &ServedDocument<'_>,
    folders: impl IntoIterator<Item = (&'f str, Vec<&'f F>)>,
) -> Value {
    let paths: Vec<Value> = folders
        .into_iter()
        .map(|(id, chain)| bundles.folder(id, &chain))
        .collect();
    let mut projection = bundles.document(document);
    projection.extend([
        ("organizationId".to_owned(), json!(organization_id)),
        ("authorizingContainerPaths".to_owned(), paths.into()),
    ]);
    json!({ "documentId": document.id, "projection": projection })
}

/// Serves all of `updates` in one page, after the server took those in `accepted`.
pub(crate) fn document_sync_answer(
    doc_id: &str,
    commit_lsn: &str,
    accepted: &[Value],
    updates: &[Value],
) -> Value {
    json!({
        "documentId": doc_id,
        "commitLsn": commit_lsn,
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": accepted,
        "contentKeyBundles": [],
        "pullPage": {
            "hasMore": false,
            "nextCursor": Value::Null,
            "throughUpdateCount": updates.len(),
            "throughUpdateId": updates.last().and_then(|update| update.get("id")),
        },
        "updates": updates,
    })
}
