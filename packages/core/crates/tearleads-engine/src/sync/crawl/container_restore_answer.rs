//! Takes the answer to a query for many folders or documents apart.
//!
//! What the server says about one of them must not decide about another, so each
//! one is verified from its own part, as if it had been asked for alone.

use serde_json::{Map, Value};
use tearleads_client::ports::{HttpMethod, HttpRequest, HttpResponse, PortError};
use tearleads_client::repos::RepoError;
use tearleads_core::canonical::{StringMap, StringSet};

use crate::sync::SyncError;
use crate::sync::crawl::containers_types::ParentLaneCrawlOutcome;
use crate::sync::executor_trust::{
    cache_verified_container_projection, cache_verified_document_projection,
};
use crate::sync::proj::projections_bundle_parse::parse_batch_failure;
use crate::sync::proj::projections_citations::{HeldProjectionCitations, ProjectionBatchFailure};
use crate::sync::step_http::{StepPorts, StepRuntimeDeps, SyncStepProgress};
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;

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

/// What a query asks for by the ids of many. It names no held bundles, so each
/// part of the answer is complete.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum Queried {
    Folders,
    Documents,
}

impl Queried {
    const fn path(self) -> &'static str {
        match self {
            Self::Folders => "/containers/writer-projections/query",
            Self::Documents => "/documents/writer-projections/query",
        }
    }

    fn request<P: StepPorts>(
        self,
        deps: &StepRuntimeDeps<'_, P>,
        ids: &[&str],
    ) -> Result<HttpRequest, SyncError> {
        let body = match self {
            Self::Folders => crate::json_obj! { "containerIds": ids },
            Self::Documents => crate::json_obj! { "documentIds": ids },
        };
        deps.env
            .build_json_request(HttpMethod::Post, self.path(), Some(&body), true)
    }

    /// Whether `request` asks for one of them again.
    pub(in crate::sync) fn is_asked_by(self, request: &HttpRequest) -> bool {
        request.url.ends_with(self.path())
    }

    fn id_of(self, item: &Value) -> Option<&str> {
        let field = match self {
            Self::Folders => "containerId",
            Self::Documents => "documentId",
        };
        item.get(field).and_then(Value::as_str)
    }
}

/// The part of `answer` about `id`, as the answer to a query for that one alone.
///
/// # Errors
/// Returns the server's refusal of it as [`SyncError::HttpStatus`], and
/// [`SyncError::Protocol`] if the answer does not say one thing about it.
pub(in crate::sync) fn answer_about(
    answer: &Value,
    queried: Queried,
    id: &str,
) -> Result<HttpResponse, SyncError> {
    let mut items = answer
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|item| queried.id_of(item) == Some(id));
    let (Some(item), None) = (items.next(), items.next()) else {
        return Err(SyncError::protocol(
            "the answer does not name what was asked for exactly once",
        ));
    };
    if let Some(failure) = item.get("failure") {
        let ProjectionBatchFailure {
            status,
            code,
            error,
        } = parse_batch_failure(failure, "projection")?;
        return Err(SyncError::http_status(status, code, error, None, None));
    }
    let body = serde_json::to_vec(&Value::Object(part_of(answer, item)))
        .map_err(|err| SyncError::Protocol(format!("part of a projection answer: {err}")))?;
    Ok(HttpResponse {
        status: 200,
        headers: Vec::new(),
        body,
    })
}

/// Why a read stays owed.
#[derive(Debug, Clone)]
pub(in crate::sync) struct Failure {
    pub(in crate::sync) why: String,
    pub(in crate::sync) kind: FailureKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::sync) enum FailureKind {
    /// It may pass by itself, so it costs no try.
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
            why: "it changed twice while it was read".to_owned(),
            kind: FailureKind::Temporary,
        }
    }

    pub(in crate::sync) fn of(err: &SyncError) -> Self {
        let kind = match err {
            SyncError::HttpStatus(http) if matches!(http.status, 403 | 404) => FailureKind::Refused,
            _ if err.is_transient_failure() => FailureKind::Temporary,
            _ => FailureKind::Wrong,
        };
        let why = err.to_string();
        Self { why, kind }
    }
}

/// A query, and the reads that take its answer apart.
type Query<T> = (HttpRequest, Vec<Asked<T>>);

/// What the reads of one run share, because many of them rest on the same people
/// and groups.
#[derive(Default)]
pub(in crate::sync) struct SharedReads {
    pub(in crate::sync) warmed_users: StringSet,
    /// What the server did not hand out in this run.
    unread: StringMap<Failure>,
    /// The executor's trust epoch when the run last returned.
    left_at: u64,
    /// Whether another operation has committed something since the query was sent.
    pub(in crate::sync) is_overtaken: bool,
}

impl SharedReads {
    /// The run goes on, and the executor's trust epoch is `epoch`.
    pub(in crate::sync) const fn resume(&mut self, epoch: u64) {
        self.is_overtaken |= epoch != self.left_at;
    }

    /// The run returns to its caller.
    pub(in crate::sync) const fn leave(&mut self, epoch: u64) {
        self.left_at = epoch;
    }

    /// The query for `batch`, which names an id for each, and the reads that take the
    /// answer apart. `is_repeat` marks the query for what was overtaken in a run.
    pub(in crate::sync) fn ask<P: StepPorts, T>(
        &mut self,
        deps: &mut StepRuntimeDeps<'_, P>,
        queried: Queried,
        batch: Vec<(String, T)>,
        is_repeat: bool,
    ) -> Result<Option<Query<T>>, SyncError> {
        if batch.is_empty() {
            return Ok(None);
        }
        let ids = Vec::from_iter(batch.iter().map(|(id, _)| id.as_str()));
        let request = queried.request(deps, &ids)?;
        let mut asked = Vec::with_capacity(batch.len());
        for (id, owed) in batch {
            let warmed_users = &mut self.warmed_users;
            asked.push(Asked::start(
                owed,
                (queried, &id),
                is_repeat,
                deps,
                warmed_users,
            )?);
        }
        self.is_overtaken = false;
        Ok(Some((request, asked)))
    }

    /// Returns the subject to record while `request` is in flight, or `Err` with
    /// the cached failure if this run already failed to read that subject.
    pub(in crate::sync) fn check_request(
        &mut self,
        request: &HttpRequest,
    ) -> Result<String, Failure> {
        let subject = subject_of(&request.url);
        if let Some(failure) = self.unread.get(subject).cloned() {
            self.warmed_users.clear();
            return Err(failure);
        }
        Ok(subject.to_owned())
    }

    /// What `err` means, also for the next one that needs the same answer.
    pub(in crate::sync) fn remember(&mut self, asking: Option<String>, err: &SyncError) -> Failure {
        let failure = Failure::of(err);
        // Only an HTTP/transport failure of the in-flight request applies to the
        // next one needing that same subject; later verification errors (such
        // as `RecipientBehind` after a 200 OK) are about this one alone.
        if is_http_answer_failure(err)
            && let Some(subject) = asking
        {
            let _ = self.unread.insert(subject, failure.clone());
            // A signer whose keys did not arrive is not known, or the next one
            // would look as if nobody had signed it.
            self.warmed_users.clear();
        }
        failure
    }
}

/// What a request to `url` reads. Policy pages share one subject, while a
/// historical `member-envelopes?stateHash=...` fetch stays keyed on its own URL
/// so a missing historical state does not block the group's current policy.
fn subject_of(url: &str) -> &str {
    let path = url.split_once('?').map_or(url, |(path, _)| path);
    if path.ends_with("/member-envelopes") {
        url
    } else {
        path
    }
}

/// Whether `err` is an HTTP or transport failure of the in-flight request
/// itself (as opposed to a later verification error such as `RecipientBehind`).
const fn is_http_answer_failure(err: &SyncError) -> bool {
    matches!(
        err,
        SyncError::Port(PortError::Network(_))
            | SyncError::HttpStatus(_)
            | SyncError::PreparationExhausted(_)
            | SyncError::AmbiguousPreparationOutcome(_)
    )
}

/// One folder or document of a batch query, whose initial uncited answer must be
/// decoded against an empty [`HeldProjectionCitations`].
pub(in crate::sync) struct Asked<T> {
    pub(in crate::sync) owed: T,
    /// Whether another operation overtook the first answer in this run.
    pub(in crate::sync) is_repeat: bool,
    is_decoding_answer: bool,
    /// It starts before the query is sent, so it notices what other operations
    /// commit while the answer is on its way.
    pub(in crate::sync) read: FetchVerifiedProjectionStep,
}

impl<T> Asked<T> {
    /// Starts the read of `id` for `owed` without sending `knownCitations`,
    /// standing in for the batch query sent for it.
    fn start<P: StepPorts>(
        owed: T,
        (queried, id): (Queried, &str),
        is_repeat: bool,
        deps: &mut StepRuntimeDeps<'_, P>,
        warmed_users: &mut StringSet,
    ) -> Result<Self, SyncError> {
        // What was read before says nothing about the time after it.
        let mut read = match queried {
            Queried::Folders => {
                deps.exec.remove_verified_container_projection(id);
                FetchVerifiedProjectionStep::container(id.to_owned())
            }
            Queried::Documents => {
                deps.exec.forget_document_head(id);
                FetchVerifiedProjectionStep::document(id)
            }
        };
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

/// Steps `read` with an empty [`HeldProjectionCitations`] so an uncited query
/// neither sends `knownCitations` nor resolves or evicts held citations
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
        if projection.get("documentManifest").is_some() {
            cache_verified_document_projection(
                deps.held_citations,
                crate::sync::executor::VerifiedDocumentHeadRef::from_verified(projection),
            );
        } else {
            cache_verified_container_projection(
                deps.held_citations,
                crate::sync::executor::VerifiedContainerProjectionRef::from_verified(projection),
            );
        }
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
                | RepoError::CorruptRow(_)
                | RepoError::SavepointRollbackFailed(_)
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
            // The query sent no knownCitations, so the omitted hashes of another
            // one must not reach this part.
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
        assert!(is_http_answer_failure(&SyncError::http_status(
            503,
            None,
            "later".to_owned(),
            None,
            None
        )));
    }
}
