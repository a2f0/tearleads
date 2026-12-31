//! Who can open a folder, for a page that shows it. The page gets only what this device has
//! checked, so a server can leave nobody out of the state that was signed, nor add anybody.

use std::fmt;

use serde_json::Value;
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_core::canonical::{StringSet, compare_canonical_strings, sort_stable_by};

use crate::sync::SyncError;
use crate::sync::documents::document_access_parse::{
    FolderAccessGrantView, FolderAccessLevelView, FolderAccessView, parse_folder_access_view,
};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};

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
                return Ok(SyncStepProgress::Done(show_access(
                    &parse_folder_access_view(held),
                )));
            }
        }
        let is_answered = matches!(&incoming, Some(Ok(answer)) if answer.status == 200);
        match self.fetch.step(deps, incoming, &mut self.warmed_users) {
            Ok(SyncStepProgress::Done(folder)) => Ok(SyncStepProgress::Done(show_access(
                &parse_folder_access_view(&folder),
            ))),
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
fn show_access(view: &FolderAccessView<'_>) -> Value {
    let levels: Vec<Value> = view
        .levels
        .iter()
        .map(FolderAccessLevelView::to_json)
        .collect();
    let mut grants: Vec<&FolderAccessGrantView<'_>> = view.grants.iter().collect();
    sort_stable_by(&mut grants, |left, right| {
        compare_canonical_strings(
            left.subject_type.unwrap_or_default(),
            right.subject_type.unwrap_or_default(),
        )
        .then_with(|| {
            compare_canonical_strings(
                left.subject_id.unwrap_or_default(),
                right.subject_id.unwrap_or_default(),
            )
        })
    });
    let grant_rows: Vec<Value> = grants
        .into_iter()
        .copied()
        .map(FolderAccessGrantView::to_json)
        .collect();
    crate::json_obj! { "status": "read", "levels": levels, "grants": grant_rows }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{parse_folder_access_view, show_access};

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
        let shown = show_access(&parse_folder_access_view(&nested()));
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
        let shown = show_access(&parse_folder_access_view(&nested()));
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
