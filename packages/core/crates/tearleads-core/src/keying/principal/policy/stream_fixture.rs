//! Requests to `StepPrincipalPolicy`, and signed states of a group whose lists were
//! streamed to it.

use tearleads_proto::v1::step_principal_policy_response::Outcome;
use tearleads_proto::v1::{ErrorResponse, StepPrincipalPolicyRequest, StepPrincipalPolicyResponse};

use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, rpc_call};
use crate::hash::sha256_bytes;
use crate::keying::base64::decode_canonical_base64;
use crate::keying::principal::{
    PrincipalState, principal_container_grant_root, principal_member_envelopes_root,
    principal_membership_root, principal_projection_root,
};
use crate::keying::{JsValue, KeyingResult, read_artifact};

pub(super) fn step(json: &str) -> Result<StepPrincipalPolicyResponse, ErrorResponse> {
    let input = Some(artifact(json));
    rpc_call(
        "tearleads.core.v1.PrincipalKeyingService/StepPrincipalPolicy",
        &StepPrincipalPolicyRequest { input },
    )
}

pub(super) fn step_ok(json: &str) -> String {
    match step(json).unwrap().outcome {
        Some(Outcome::Json(text)) => text,
        other => panic!("expected json outcome, got {other:?}"),
    }
}

/// Whether a step that could be read was refused.
pub(super) fn step_refuses(json: &str) -> bool {
    matches!(step(json).unwrap().outcome, Some(Outcome::Refusal(_)))
}

fn field<'a>(json: &'a str, key: &str) -> CanonicalJson<'a> {
    let parsed = parse_canonical_json(json).unwrap();
    parsed.as_object().unwrap().get(key).unwrap().clone()
}

pub(super) fn json_str(json: &str, key: &str) -> String {
    field(json, key).as_str().unwrap().to_owned()
}

pub(super) fn json_field(json: &str, key: &str) -> String {
    field(json, key).to_canonical_string()
}

/// Sends each of `chunks` in a step of its own, and returns the handle of the summary.
/// `request` gets a chunk, the handle that carries on from the step before, and whether
/// more follow.
pub(super) fn stream_steps<T>(chunks: &[T], request: impl Fn(&T, &str, bool) -> String) -> String {
    let mut carry = String::new();
    for (idx, chunk) in chunks.iter().enumerate() {
        let more = idx + 1 < chunks.len();
        let answer = step_ok(&request(chunk, &carry, more));
        if !more {
            return json_str(&answer, "summary");
        }
        carry = format!(r#","carry":"{}""#, json_str(&answer, "carry"));
    }
    unreachable!("chunks must be non-empty")
}

/// [`stream_steps`] of a list. `extra` is added to each request.
pub(super) fn stream_list(kind: &str, chunks: &[&str], extra: &str) -> String {
    stream_steps(chunks, |chunk, carry, more| {
        format!(r#"{{"kind":"{kind}","items":[{chunk}]{extra}{carry},"more":{more}}}"#)
    })
}

/// What `read` makes of `json`, read as the port reads an artifact.
pub(super) fn read<T>(json: &str, read: impl for<'t> FnOnce(JsValue<'t>) -> T) -> T {
    read_artifact(Some(&artifact(json)), "json", |value| Ok(read(value)))
        .unwrap()
        .unwrap()
}

fn root(items: &[String], root_of: impl FnOnce(JsValue<'_>) -> KeyingResult<[u8; 32]>) -> String {
    let list = format!("[{}]", items.join(","));
    encode_lower_hex(&read(&list, root_of).unwrap())
}

/// The fingerprint of every key that a test does not name.
pub(super) const FINGERPRINT: &str =
    "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";

fn member(user_id: &str, role: &str, fingerprint: &str) -> String {
    format!(
        r#"{{"userId":"{user_id}","role":"{role}","identityBundleFingerprint":"{fingerprint}"}}"#
    )
}

fn envelope(user_id: &str) -> String {
    let kem = format!("{}AAA=", "AAAA".repeat(522));
    let wrapped = format!("{}AA==", "AAAA".repeat(1061));
    format!(
        r#"{{"userId":"{user_id}","userDeviceStateHash":"{FINGERPRINT}","userKeyEpoch":1,"memberKeyFingerprint":"{FINGERPRINT}","kemCipherText":"{kem}","wrappedKey":"{wrapped}"}}"#
    )
}

/// What a state of the group `g-1` says.
pub(super) struct GroupSpec<'a> {
    pub(super) version: u32,
    pub(super) prev_hash: Option<&'a str>,
    /// 1 or 2. The second epoch has another key.
    pub(super) key_epoch: u32,
    /// The ID, role and identity of each member.
    pub(super) members: &'a [(&'a str, &'a str, &'a str)],
    /// The folder and access level of each grant.
    pub(super) grants: &'a [(&'a str, &'a str)],
    /// Who gets the group's key.
    pub(super) envelopes: &'a [&'a str],
    pub(super) payload: &'a str,
    /// Whom the membership root names, if not the members.
    pub(super) users: Option<&'a [&'a str]>,
    /// What the state says the lists hold, if that is not so.
    pub(super) member_count: Option<usize>,
    pub(super) grant_count: Option<usize>,
    pub(super) external_authority: &'a str,
    pub(super) signer: &'a str,
}

/// The first state of a group with one admin and one grant.
pub(super) const FIRST_STATE: GroupSpec<'static> = GroupSpec {
    version: 1,
    prev_hash: None,
    key_epoch: 1,
    members: &[("alice", "admin", FINGERPRINT)],
    grants: &[("c-1", "read")],
    envelopes: &["alice"],
    payload: "cipher-1",
    users: None,
    member_count: None,
    grant_count: None,
    external_authority: "null",
    signer: "alice",
};

/// A signed state, and the lists that it commits to.
pub(super) struct GroupState {
    pub(super) state: String,
    pub(super) hash: String,
    pub(super) members: Vec<String>,
    pub(super) grants: Vec<String>,
    pub(super) envelopes: Vec<String>,
}

impl GroupSpec<'_> {
    pub(super) fn build(&self) -> GroupState {
        let (version, key_epoch, signer) = (self.version, self.key_epoch, self.signer);
        let members = self.members.iter();
        let users: Vec<&str> = self.users.map_or_else(
            || members.clone().map(|(user, ..)| *user).collect(),
            <[&str]>::to_vec,
        );
        let users = users.iter();
        let users: Vec<String> = users
            .map(|user| format!(r#"{{"userId":"{user}"}}"#))
            .collect();
        let members: Vec<String> = members
            .map(|(user, role, fp)| member(user, role, fp))
            .collect();
        let grants = self.grants.iter();
        let grants: Vec<String> = grants
            .map(|(folder, level)| {
                format!(r#"{{"containerId":"{folder}","accessLevel":"{level}"}}"#)
            })
            .collect();
        let envelopes: Vec<String> = self.envelopes.iter().map(|user| envelope(user)).collect();
        let prev_hash = self
            .prev_hash
            .map_or_else(|| "null".to_owned(), |hash| format!(r#""{hash}""#));
        let key = if key_epoch == 1 { "AAAA" } else { "BBBB" }.repeat(522);
        let key = format!("{key}AAA=");
        let unsigned = format!(
            r#"{{"principalType":"group","principalId":"g-1","version":{version},"prevStateHash":{prev_hash},"keyEpoch":{key_epoch},"encapsulationPublicKey":"{key}","keyFingerprint":"{}","membershipMode":"projection","membershipRoot":"{}","memberEnvelopesRoot":"{}","projectionRoot":"{}","grantRoot":"{}","payloadCiphertextHash":"{}","memberCount":{},"grantCount":{},"externalAuthority":{},"signedAt":"2026-04-26T00:00:00.000Z","signerDeviceId":"d-1","signerUserId":"{signer}","signerUserKeyFingerprint":"{FINGERPRINT}"}}"#,
            encode_lower_hex(&sha256_bytes(&decode_canonical_base64(&key).unwrap())),
            root(&users, principal_membership_root),
            root(&envelopes, principal_member_envelopes_root),
            root(&members, principal_projection_root),
            root(&grants, principal_container_grant_root),
            encode_lower_hex(&sha256_bytes(self.payload.as_bytes())),
            self.member_count.unwrap_or(members.len()),
            self.grant_count.unwrap_or(grants.len()),
            self.external_authority,
        );
        let hash = read(&unsigned, |state| {
            encode_lower_hex(&PrincipalState::normalize(state).unwrap().hash())
        });
        let state = format!(
            r#"{},"stateHash":"{hash}","signature":"sig"}}"#,
            unsigned.trim_end_matches('}')
        );
        GroupState {
            state,
            hash,
            members,
            grants,
            envelopes,
        }
    }
}

/// A state as an entry of a chain, with the handles of its lists. `extra` is added to it.
pub(super) fn entry(state: &str, projection: &str, grants: &str, extra: &str) -> String {
    format!(
        r#"{{"state":{state},"detachedProjection":"{projection}","detachedGrants":"{grants}"{extra}}}"#
    )
}
