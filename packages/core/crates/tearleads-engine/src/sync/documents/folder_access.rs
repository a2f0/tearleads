//! Who can open a folder, for a page that shows it. The page gets only what this device has
//! checked, so a server can leave nobody out of the state that was signed, nor add anybody.

use std::fmt;

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_core::canonical::{StringSet, compare_canonical_strings, sort_stable_by};

use crate::sync::SyncError;
use crate::sync::crawl::places::places_parse::json_array as list;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

/// What a page sees of the signed state of each folder on the path.
const OF_STATE: [&str; 4] = [
    "containerId",
    "eventHash",
    "parentContainerId",
    "parentManifestHash",
];
/// What it sees of the key of each.
const OF_KEY: [&str; 5] = [
    "containerKeyEpoch",
    "containerKeyEpochId",
    "keyEpochHash",
    "keyTargetHash",
    "parentContainerKeyEpochId",
];

/// Reads one folder, if this device has no checked copy of it that is current.
pub struct ReadFolderAccessStepMachine {
    container_id: String,
    fetch: FetchVerifiedProjectionStep,
    warmed_users: StringSet,
}

impl fmt::Debug for ReadFolderAccessStepMachine {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ReadFolderAccessStepMachine")
            .field("container_id", &self.container_id)
            .finish_non_exhaustive()
    }
}

impl ReadFolderAccessStepMachine {
    /// Prepares the read of `container_id`.
    #[must_use]
    pub fn new(container_id: String) -> Self {
        Self {
            fetch: FetchVerifiedProjectionStep::container(container_id.clone()),
            container_id,
            warmed_users: StringSet::new(),
        }
    }

    /// The folder that is read.
    #[must_use]
    pub fn container_id(&self) -> &str {
        &self.container_id
    }

    /// Goes on to the next request, or to what the page shows: `status` is `read`, or
    /// `unavailable` if the server does not hand out the folder.
    ///
    /// # Errors
    /// Returns [`SyncError`] if the folder could not be read, or if what the server sent does
    /// not hold up. The latter is recorded as a security incident.
    #[inline(never)]
    pub fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        if incoming.is_none() {
            let held = deps
                .exec
                .cached_container_projection(deps.storage, &self.container_id)?;
            if let Some(held) = held {
                return Ok(SyncStepProgress::Done(show_access(held)));
            }
        }
        let is_answered = matches!(&incoming, Some(Ok(answer)) if answer.status == 200);
        match self.fetch.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::Done(folder)) => Ok(SyncStepProgress::Done(show_access(&folder))),
            // The query itself was answered, so this is what it says of the folder.
            Err(SyncError::HttpStatus(http)) if matches!(http.status, 403 | 404) && is_answered => {
                Ok(SyncStepProgress::Done(
                    crate::json_obj! { "status": "unavailable" },
                ))
            }
            next => next,
        }
    }
}

/// What a page shows of the checked `folder`: the levels from the top folder down to it, and
/// everybody who has access through one of them.
fn show_access(folder: &Value) -> Value {
    let path = list(folder, "path");
    let mut levels = Vec::with_capacity(path.len());
    let mut grants = Vec::new();
    for (index, (bundle, key)) in path.iter().zip(list(folder, "containerKeks")).enumerate() {
        let state = bundle.get("state").unwrap_or(&Value::Null);
        let given = list(state, "directGrants");
        let mut level = Map::new();
        copy(state, &OF_STATE, &mut level);
        copy(key, &OF_KEY, &mut level);
        copy(bundle, &["manifestHash"], &mut level);
        for (name, count) in [
            ("directGrantCount", given.len()),
            (
                "manifestHistoryCount",
                list(key, "containerManifestHistory").len(),
            ),
            ("recipientTargetCount", list(key, "recipientTargets").len()),
            (
                "referencedPrincipalCount",
                list(state, "referencedPrincipalHeads").len(),
            ),
            ("wrapCount", list(key, "wraps").len()),
        ] {
            let _ = level.insert(name.to_owned(), count.into());
        }
        levels.push(Value::Object(level));
        for grant in given {
            let mut row = Map::new();
            copy(
                grant,
                &["accessLevel", "subjectId", "subjectType"],
                &mut row,
            );
            let source = state.get("containerId").cloned().unwrap_or_default();
            let _ = row.insert("sourceContainerId".to_owned(), source);
            let _ = row.insert("inherited".to_owned(), (index + 1 < path.len()).into());
            grants.push(Value::Object(row));
        }
    }
    sort_stable_by(&mut grants, |left, right| {
        let compare = |name| {
            let [left, right] = [left, right].map(|row| row.get(name).and_then(Value::as_str));
            compare_canonical_strings(left.unwrap_or_default(), right.unwrap_or_default())
        };
        compare("subjectType").then_with(|| compare("subjectId"))
    });
    crate::json_obj! { "status": "read", "levels": levels, "grants": grants }
}

fn copy(from: &Value, fields: &[&str], to: &mut Map<String, Value>) {
    for field in fields {
        let value = from.get(field).cloned().unwrap_or_default();
        let _ = to.insert((*field).to_owned(), value);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::show_access;

    fn grant(subject_type: &str, subject_id: &str, access_level: &str) -> Value {
        json!({ "accessLevel": access_level, "subjectId": subject_id, "subjectType": subject_type })
    }

    /// A folder in another one. `é` comes after `z` by code units, and after `e` in any
    /// language.
    fn nested() -> Value {
        json!({
            "containerId": "inner",
            "path": [
                { "manifestHash": "m-outer", "state": {
                    "containerId": "outer", "eventHash": "e-outer",
                    "parentContainerId": null, "parentManifestHash": null,
                    "directGrants": [grant("user", "é", "admin"), grant("user", "b", "read")],
                    "referencedPrincipalHeads": [],
                } },
                { "manifestHash": "m-inner", "state": {
                    "containerId": "inner", "eventHash": "e-inner",
                    "parentContainerId": "outer", "parentManifestHash": "m-outer",
                    "directGrants": [
                        grant("user", "z", "read"), grant("user", "b", "write"),
                        grant("user", "B", "read"), grant("group", "z", "read"),
                    ],
                    "referencedPrincipalHeads": [{ "principalId": "z" }],
                } },
            ],
            "containerKeks": [
                { "containerKeyEpoch": 1, "containerKeyEpochId": "k-outer",
                  "keyEpochHash": "h-outer", "keyTargetHash": "t-outer",
                  "parentContainerKeyEpochId": null, "containerManifestHistory": [],
                  "recipientTargets": [1, 2], "wraps": [1, 2] },
                { "containerKeyEpoch": 7, "containerKeyEpochId": "k-inner",
                  "keyEpochHash": "h-inner", "keyTargetHash": "t-inner",
                  "parentContainerKeyEpochId": "k-outer", "containerManifestHistory": [1],
                  "recipientTargets": [1, 2, 3, 4, 5], "wraps": [1, 2, 3, 4] },
            ],
        })
    }

    #[test]
    fn who_has_access_through_a_folder_above_is_shown_with_that_folder() {
        let shown = show_access(&nested());
        let rows: Vec<_> = shown["grants"].as_array().unwrap().iter().collect();
        let rows = rows.iter().map(|row| {
            let field = |name: &str| row[name].as_str().unwrap();
            (
                field("subjectType"),
                field("subjectId"),
                field("accessLevel"),
                field("sourceContainerId"),
                row["inherited"].as_bool().unwrap(),
            )
        });
        assert_eq!(
            rows.collect::<Vec<_>>(),
            [
                ("group", "z", "read", "inner", false),
                ("user", "B", "read", "inner", false),
                ("user", "b", "read", "outer", true),
                ("user", "b", "write", "inner", false),
                ("user", "z", "read", "inner", false),
                ("user", "é", "admin", "outer", true),
            ]
        );
    }

    #[test]
    fn each_folder_above_is_shown_from_the_top_with_its_own_key() {
        let shown = show_access(&nested());
        assert_eq!(shown["status"], "read");
        let levels = shown["levels"].as_array().unwrap();
        assert_eq!(levels.len(), 2);
        assert_eq!(levels[0]["containerId"], "outer");
        assert_eq!(levels[0]["containerKeyEpochId"], "k-outer");
        assert_eq!(
            levels[1],
            json!({
                "containerId": "inner",
                "containerKeyEpoch": 7,
                "containerKeyEpochId": "k-inner",
                "directGrantCount": 4,
                "eventHash": "e-inner",
                "keyEpochHash": "h-inner",
                "keyTargetHash": "t-inner",
                "manifestHash": "m-inner",
                "manifestHistoryCount": 1,
                "parentContainerId": "outer",
                "parentContainerKeyEpochId": "k-outer",
                "parentManifestHash": "m-outer",
                "recipientTargetCount": 5,
                "referencedPrincipalCount": 1,
                "wrapCount": 4,
            })
        );
    }
}
