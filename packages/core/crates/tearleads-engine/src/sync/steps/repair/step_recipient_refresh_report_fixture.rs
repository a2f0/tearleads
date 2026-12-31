//! Outcome reporting and refusal helpers for `step_recipient_refresh_fixtures`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::HttpResponse;

use crate::admin::tests::admin_group_commit_fixtures::TEAM;
use crate::sync::tests::sync_container_test_helpers::RecordedRequest;
use crate::sync::tests::sync_transport_tests::json_resp;

use crate::sync::SyncError;
use crate::sync::mutations::GroupPrincipalPolicyRef;

/// What became of a request for a new key or a share.
pub(in crate::sync) struct Repaired {
    /// The requests for a user or a group.
    pub(in crate::sync) reads: Vec<String>,
    pub(in crate::sync) writes: Vec<RecordedRequest>,
    pub(in crate::sync) result: Result<(), SyncError>,
}

impl Repaired {
    pub(in crate::sync) fn new(
        requests: Vec<RecordedRequest>,
        result: Result<(), SyncError>,
    ) -> Self {
        let (writes, reads): (Vec<_>, Vec<_>) = requests
            .into_iter()
            .partition(|request| request.body.is_some());
        Self {
            reads: reads.into_iter().map(|read| read.url).collect(),
            writes: writes
                .into_iter()
                .filter(|write| !write.url.ends_with("/query"))
                .collect(),
            result,
        }
    }

    /// How often the server was asked for the group.
    pub(in crate::sync) fn group_reads(&self) -> usize {
        let path = format!("/principals/group/{TEAM}/policy");
        self.reads.iter().filter(|url| url.contains(&path)).count()
    }

    /// The version of the group that each write cites.
    pub(in crate::sync) fn cited(&self) -> Vec<u64> {
        let bodies = self.writes.iter().filter_map(|write| write.body.as_ref());
        bodies.filter_map(cited_version).collect()
    }
}

/// The version of the group that a request cites.
pub(in crate::sync) fn cited_version(body: &Value) -> Option<u64> {
    // A new folder comes with its document.
    [body, &body["container"]]
        .into_iter()
        .find_map(|request| request["principalPolicyRefs"][0]["version"].as_u64())
}

/// The server's refusal of a request that cites an older state of the group.
pub(in crate::sync) fn cites_an_older_group(head: &GroupPrincipalPolicyRef) -> HttpResponse {
    json_resp(
        409,
        &json!({
            "error": "a newer policy exists",
            "code": "principal_policy_stale",
            "principalHeads": [{
                "principalType": "group",
                "principalId": head.principal_id,
                "version": head.version,
                "keyEpoch": head.key_epoch,
                "keyFingerprint": head.key_fingerprint,
                "stateHash": head.state_hash,
            }],
        }),
    )
}
