//! Takes the answer to a query for many folders apart.
//!
//! What the server says about one folder must not decide about another, so each
//! one is verified from its own part, as if it had been asked for alone.

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::container_restorations::ContainerRestoration;
use tearleads_core::canonical::StringSet;

use crate::sync::SyncError;
use crate::sync::containers_types::ParentLaneCrawlOutcome;
use crate::sync::executor_trust::cache_verified_container_projection;
use crate::sync::projections_citations::{
    HeldProjectionCitations, ProjectionBatchFailure, parse_batch_failure,
};
use crate::sync::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::step_projection::FetchVerifiedProjectionStep;

/// The best that the server's answers in one run came to.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord)]
pub enum RestorationResult {
    /// It said nothing about any folder.
    #[default]
    Unanswered,
    /// It answered, and every such folder stays hidden.
    TurnedDown,
    /// A folder was shown.
    Shown,
}

/// What one run of [`super::step_container_restore::ContainerRestorationStep`] did.
#[derive(Debug, Default)]
pub struct ContainerRestorationOutcome {
    /// What the folders shown owe next, as after a listing.
    pub listed: ParentLaneCrawlOutcome,
    /// What the answers came to.
    pub result: RestorationResult,
    /// Whether a folder waits for its organization's sync to resume.
    pub paused: bool,
    /// Whether more folders are waiting than one run reads.
    pub more_owed: bool,
    /// Why a folder has to be read again later, if one has to.
    pub retry: Option<String>,
}

/// The part of `answer` about `container_id`, as the answer to a query for that
/// folder alone.
///
/// # Errors
/// Returns the server's refusal of the folder as [`SyncError::HttpStatus`], and
/// [`SyncError::Protocol`] if the answer does not say one thing about it.
pub(in crate::sync) fn answer_about(
    answer: &Value,
    container_id: &str,
) -> Result<HttpResponse, SyncError> {
    let mut items = answer
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| item.get("containerId").and_then(Value::as_str) == Some(container_id));
    let (Some(item), None) = (items.next(), items.next()) else {
        return Err(SyncError::protocol(
            "the answer does not name the folder exactly once",
        ));
    };
    if let Some(failure) = item.get("failure") {
        let ProjectionBatchFailure {
            status,
            code,
            error,
        } = parse_batch_failure(failure, "container projection")?;
        return Err(SyncError::HttpStatus {
            status,
            code,
            message: error,
            retry_after_ms: None,
            body: None,
        });
    }
    let body = serde_json::to_vec(&Value::Object(part_of(answer, item)))
        .map_err(|err| SyncError::Protocol(format!("part of a folder answer: {err}")))?;
    Ok(HttpResponse {
        status: 200,
        headers: Vec::new(),
        body,
    })
}

/// Why a folder stays owed.
#[derive(Debug, Clone)]
pub(in crate::sync) struct Failure {
    pub(in crate::sync) why: String,
    pub(in crate::sync) kind: FailureKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum FailureKind {
    /// It may pass by itself, so it costs the folder no try.
    Temporary,
    /// The server refused what was asked for (`403`, `404`).
    Refused,
    /// The answer does not hold.
    Wrong,
}

impl Failure {
    /// Another operation overtook the read twice.
    pub(in crate::sync) fn overtaken() -> Self {
        Self {
            why: "the folder changed twice while it was read".to_owned(),
            kind: FailureKind::Temporary,
        }
    }

    pub(in crate::sync) fn of(err: &SyncError) -> Self {
        let kind = match err {
            SyncError::HttpStatus {
                status: 403 | 404, ..
            } => FailureKind::Refused,
            _ if err.is_transient_failure() => FailureKind::Temporary,
            _ => FailureKind::Wrong,
        };
        let why = err.to_string();
        Self { why, kind }
    }
}

/// What a request to `url` reads. Policy pages share one subject, while a
/// historical `member-envelopes?stateHash=...` fetch stays keyed on its own URL
/// so a missing historical state does not block the group's current policy.
pub(in crate::sync) fn subject_of(url: &str) -> &str {
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    if path.ends_with("/member-envelopes") {
        url
    } else {
        path
    }
}

/// Whether `err` is an HTTP or transport failure of the in-flight request
/// itself (as opposed to a later verification error such as `RecipientBehind`).
pub(in crate::sync) const fn is_http_answer_failure(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Port(PortError::Network(_))
            | SyncError::HttpStatus { .. }
            | SyncError::PreparationExhausted { .. }
            | SyncError::AmbiguousPreparationOutcome(_)
    )
}

/// One folder of a batch query, whose initial uncited answer must be decoded
/// against an empty [`HeldProjectionCitations`].
pub(in crate::sync) struct AskedFolder {
    pub(in crate::sync) owed: ContainerRestoration,
    /// Whether another operation overtook the first answer in this run.
    pub(in crate::sync) is_repeat: bool,
    is_decoding_answer: bool,
    /// It starts before the query is sent, so it notices what other operations
    /// commit while the answer is on its way.
    pub(in crate::sync) read: FetchVerifiedProjectionStep,
}

impl AskedFolder {
    /// Starts a read for `owed` without sending `knownCitations`, standing in
    /// for the batch query sent for it.
    pub(in crate::sync) fn start<P: StepPorts>(
        owed: ContainerRestoration,
        is_repeat: bool,
        deps: &mut StepRuntimeDeps<'_, P>,
        warmed_users: &mut StringSet,
    ) -> Result<Self, SyncError> {
        deps.exec
            .remove_verified_container_projection(&owed.container_id);
        let mut read = FetchVerifiedProjectionStep::container(owed.container_id.clone());
        let _ = step_without_citations(&mut read, deps, None, warmed_users)?;
        Ok(Self {
            owed,
            is_repeat,
            is_decoding_answer: true,
            read,
        })
    }

    /// Advances `self.read`, decoding its initial uncited query answer against
    /// an empty [`HeldProjectionCitations`] so a dishonest server cannot resolve
    /// or evict held citations.
    pub(in crate::sync) fn step<P: StepPorts>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        incoming: Option<Result<HttpResponse, PortError>>,
        warmed_users: &mut StringSet,
    ) -> Result<SyncStepProgress<Value>, SyncError> {
        if std::mem::take(&mut self.is_decoding_answer) {
            step_without_citations(&mut self.read, deps, incoming, warmed_users)
        } else {
            self.read.step(deps, incoming, warmed_users)
        }
    }
}

/// Steps `read` with an empty [`HeldProjectionCitations`] so an uncited folder
/// query neither sends `knownCitations` nor resolves or evicts held citations
/// when decoding the server's answer.
fn step_without_citations<P: StepPorts>(
    read: &mut FetchVerifiedProjectionStep,
    deps: &mut StepRuntimeDeps<'_, P>,
    incoming: Option<Result<HttpResponse, PortError>>,
    warmed_users: &mut StringSet,
) -> Result<SyncStepProgress<Value>, SyncError> {
    let mut no_citations = HeldProjectionCitations::default();
    let mut isolated = StepRuntimeDeps::<P> {
        exec: deps.exec,
        storage: deps.storage,
        blob_store: None,
        crypto: deps.crypto,
        rng: deps.rng,
        held_citations: &mut no_citations,
        editing_sessions: None,
        env: deps.env,
    };
    let progress = read.step(&mut isolated, incoming, warmed_users)?;
    if let SyncStepProgress::Done(ref projection) = progress {
        cache_verified_container_projection(deps.held_citations, projection);
    }
    Ok(progress)
}

/// Whether `err` is a local SQLite failure rather than a protocol or
/// verification refusal.
pub(in crate::sync) const fn is_local_database_error(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Repo(
            RepoError::Storage(_)
                | RepoError::Schema(_)
                | RepoError::CorruptRow { .. }
                | RepoError::SavepointRollbackFailed { .. }
        )
    )
}

/// `answer` with `item` as its only result and only the bundles that it names.
fn part_of(answer: &Value, item: &Value) -> Map<String, Value> {
    let mut named = tearleads_core::canonical::StringSet::new();
    collect_strings(item, &mut named);
    let mut part = Map::new();
    for (field, value) in answer.as_object().into_iter().flatten() {
        let own = match (field.as_str(), value) {
            ("results", _) => Value::Array(vec![item.clone()]),
            // The query sent no knownCitations, so another folder's omitted
            // hashes must not reach this folder's part.
            ("omittedBundles", Value::Array(_)) => Value::Array(Vec::new()),
            ("bundles", Value::Object(bundles)) => {
                let mut own = Map::new();
                for (hash, bundle) in bundles {
                    if named.contains(hash.as_str()) {
                        let _ = own.insert(hash.clone(), bundle.clone());
                    }
                }
                Value::Object(own)
            }
            _ => value.clone(),
        };
        let _ = part.insert(field.clone(), own);
    }
    part
}

fn collect_strings(value: &Value, found: &mut tearleads_core::canonical::StringSet) {
    match value {
        Value::String(text) => {
            let _ = found.insert_str(text);
        }
        Value::Array(items) => items.iter().for_each(|item| collect_strings(item, found)),
        Value::Object(fields) => fields
            .values()
            .for_each(|field| collect_strings(field, found)),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::{is_http_answer_failure, subject_of};
    use crate::sync::SyncError;
    use crate::sync::recipient_checkpoints::Recipient;

    #[test]
    fn historical_member_envelopes_stay_keyed_separately_from_current_policy() {
        let base = "https://api.example/principals/group/team/policy";
        assert_eq!(subject_of(base), base);
        assert_eq!(subject_of(&format!("{base}?cursor=p2")), base);
        let h1 = format!("{base}/member-envelopes?stateHash=aaa");
        let h2 = format!("{base}/member-envelopes?stateHash=bbb");
        assert_eq!(subject_of(&h1), h1);
        assert_ne!(subject_of(&h1), base);
        assert_ne!(subject_of(&h1), subject_of(&h2));
    }

    #[test]
    fn non_http_transient_errors_do_not_count_as_http_answer_failures() {
        assert!(!is_http_answer_failure(&SyncError::RecipientBehind(
            Recipient::Folder("ctr-1".to_owned()),
        )));
        assert!(is_http_answer_failure(&SyncError::HttpStatus {
            status: 503,
            code: None,
            message: "later".to_owned(),
            retry_after_ms: None,
            body: None,
        }));
    }
}
