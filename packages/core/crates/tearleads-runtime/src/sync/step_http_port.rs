//! The [`HttpPort`] behind step-driven workflows. It records what a blocking
//! engine function asks for and hands it answers that already arrived.

use tearleads_client::ports::{
    HttpPort, HttpRequest, HttpResponse, PortError, ReciteCandidateSnapshot, TransparencyStepTape,
    TransparencyTapeSnapshot,
};
use tearleads_engine::sync::{STEP_HTTP_YIELD_MARKER, SyncError};

use crate::remote::remote_tape::{
    MAX_REMOTE_WORKFLOW_STEPS, RecordedHttpStep, http_request_digest, is_mutating_http_request,
};

/// Explicit phase state machine for [`StepHttpPort::Tape`].
#[derive(Debug)]
pub(crate) enum TapePhase {
    Replaying { cursor: usize },
    Captured(HttpRequest),
    Diverged,
}

/// Step-driven [`HttpPort`] supporting single-shot capture/replay and
/// multi-step tape replay so `tearleads-engine`'s exact `SyncHttpClient` and
/// `AdminHttpClient` share ONE concrete `HttpPort` monomorphization.
#[derive(Debug)]
pub(crate) enum StepHttpPort {
    Capture {
        captured: Option<HttpRequest>,
    },
    Replay {
        response: Option<Result<HttpResponse, PortError>>,
    },
    Tape {
        completed: Vec<RecordedHttpStep>,
        phase: TapePhase,
        recite_snapshots: Vec<ReciteCandidateSnapshot>,
        recite_cursor: usize,
        transparency_tape: Option<TransparencyStepTape>,
    },
    /// Answers found by the request they belong to.
    Answered {
        answers: Vec<RecordedHttpStep>,
        wanted: Option<HttpRequest>,
        last_answered_at_ms: Option<u64>,
        transparency_tape: Option<TransparencyStepTape>,
    },
}

impl StepHttpPort {
    pub(crate) const fn capture() -> Self {
        Self::Capture { captured: None }
    }

    pub(crate) const fn replay(response: Result<HttpResponse, PortError>) -> Self {
        Self::Replay {
            response: Some(response),
        }
    }

    #[cfg(test)]
    pub(crate) fn tape(completed: Vec<RecordedHttpStep>) -> Self {
        Self::tape_with_snapshots(completed, Vec::new(), Vec::new())
    }

    #[cfg(test)]
    pub(crate) fn tape_with_recite(
        completed: Vec<RecordedHttpStep>,
        recite_snapshots: Vec<ReciteCandidateSnapshot>,
    ) -> Self {
        Self::tape_with_snapshots(completed, recite_snapshots, Vec::new())
    }

    pub(crate) fn tape_with_snapshots(
        completed: Vec<RecordedHttpStep>,
        recite_snapshots: Vec<ReciteCandidateSnapshot>,
        transparency_snapshots: Vec<TransparencyTapeSnapshot>,
    ) -> Self {
        Self::Tape {
            completed,
            phase: TapePhase::Replaying { cursor: 0 },
            recite_snapshots,
            recite_cursor: 0,
            transparency_tape: Some(TransparencyStepTape::positional(transparency_snapshots)),
        }
    }

    #[cfg(test)]
    pub(crate) fn answered(answers: Vec<RecordedHttpStep>) -> Self {
        Self::answered_with_transparency(answers, Vec::new())
    }

    pub(crate) fn answered_with_transparency(
        answers: Vec<RecordedHttpStep>,
        transparency_snapshots: Vec<TransparencyTapeSnapshot>,
    ) -> Self {
        Self::Answered {
            answers,
            wanted: None,
            last_answered_at_ms: None,
            transparency_tape: Some(TransparencyStepTape::keyed(transparency_snapshots)),
        }
    }

    /// Returns the answers, and the first request that has none.
    #[cfg(test)]
    pub(crate) fn into_answers(self) -> (Vec<RecordedHttpStep>, Option<HttpRequest>) {
        let (answers, _, wanted) = self.into_answers_with_transparency();
        (answers, wanted)
    }

    /// Returns the answers, recorded transparency tape snapshots, and the first
    /// unanswered request.
    pub(crate) fn into_answers_with_transparency(
        self,
    ) -> (
        Vec<RecordedHttpStep>,
        Vec<TransparencyTapeSnapshot>,
        Option<HttpRequest>,
    ) {
        match self {
            Self::Answered {
                answers,
                wanted,
                transparency_tape,
                ..
            } => (
                answers,
                transparency_tape.map_or_else(Vec::new, |t| t.snapshots),
                wanted,
            ),
            Self::Capture { captured } => (Vec::new(), Vec::new(), captured),
            Self::Tape { .. } | Self::Replay { .. } => (Vec::new(), Vec::new(), None),
        }
    }

    pub(crate) fn take_captured(self) -> Option<HttpRequest> {
        match self {
            Self::Capture { captured } => captured,
            Self::Tape {
                phase: TapePhase::Captured(req),
                ..
            } => Some(req),
            Self::Answered { wanted, .. } => wanted,
            Self::Tape { .. } | Self::Replay { .. } => None,
        }
    }

    /// How many requests of a replayed workflow were answered.
    pub(crate) const fn answered_count(&self) -> usize {
        match self {
            Self::Tape { completed, .. } => completed.len(),
            _ => 0,
        }
    }

    #[cfg(test)]
    pub(crate) fn into_tape_parts_with_recite(
        self,
    ) -> (
        Vec<RecordedHttpStep>,
        Vec<ReciteCandidateSnapshot>,
        TapePhase,
    ) {
        let (completed, recite_snapshots, _, phase) = self.into_tape_parts_with_snapshots();
        (completed, recite_snapshots, phase)
    }

    pub(crate) fn into_tape_parts_with_snapshots(
        self,
    ) -> (
        Vec<RecordedHttpStep>,
        Vec<ReciteCandidateSnapshot>,
        Vec<TransparencyTapeSnapshot>,
        TapePhase,
    ) {
        match self {
            Self::Tape {
                completed,
                phase,
                recite_snapshots,
                transparency_tape,
                ..
            } => (
                completed,
                recite_snapshots,
                transparency_tape.map_or_else(Vec::new, |t| t.snapshots),
                phase,
            ),
            Self::Capture { captured } => (
                Vec::new(),
                Vec::new(),
                Vec::new(),
                captured.map_or(TapePhase::Replaying { cursor: 0 }, TapePhase::Captured),
            ),
            Self::Replay { .. } | Self::Answered { .. } => (
                Vec::new(),
                Vec::new(),
                Vec::new(),
                TapePhase::Replaying { cursor: 0 },
            ),
        }
    }
}

/// Whether `err` only says that a request has no answer yet. The run then ends, and is
/// repeated with that answer.
pub(crate) fn lacks_an_answer(err: &SyncError) -> bool {
    err.is_step_http_yield()
}

impl HttpPort for StepHttpPort {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        match self {
            Self::Capture { captured } => {
                if captured.is_none() {
                    *captured = Some(request.clone());
                }
                Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
            }
            Self::Replay { response } => response.take().unwrap_or_else(|| {
                Err(PortError::Io(
                    "step-driven HTTP replay received unexpected second request".to_owned(),
                ))
            }),
            Self::Answered {
                wanted: Some(_), ..
            } => Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned())),
            Self::Answered {
                answers,
                wanted,
                last_answered_at_ms,
                ..
            } => {
                let digest = http_request_digest(request);
                if let Some(answer) = answers.iter().find(|a| a.request_digest == digest) {
                    *last_answered_at_ms = Some(answer.answered_at_ms);
                    return answer.response.clone();
                }
                if is_mutating_http_request(request) && answers.iter().any(|a| a.mutating) {
                    *last_answered_at_ms = None;
                    return Err(PortError::InvalidInput(
                        "remote workflow may change server state only once".to_owned(),
                    ));
                }
                *last_answered_at_ms = None;
                *wanted = Some(request.clone());
                Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
            }
            Self::Tape {
                completed, phase, ..
            } => match phase {
                TapePhase::Diverged => Err(PortError::InvalidInput(
                    "remote workflow replay diverged after local state change".to_owned(),
                )),
                TapePhase::Captured(_) => Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned())),
                TapePhase::Replaying { cursor } => {
                    if let Some(entry) = completed.get(*cursor) {
                        if http_request_digest(request) != entry.request_digest {
                            *phase = TapePhase::Diverged;
                            return Err(PortError::InvalidInput(
                                "remote workflow replay diverged: request mismatch after local state change"
                                    .to_owned(),
                            ));
                        }
                        *cursor += 1;
                        return entry.response.clone();
                    }
                    *phase = TapePhase::Captured(request.clone());
                    Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
                }
            },
        }
    }

    fn answered_at_ms(&self) -> Option<u64> {
        match self {
            Self::Tape {
                completed,
                phase: TapePhase::Replaying { cursor },
                ..
            } => completed
                .get(cursor.checked_sub(1)?)
                .map(|last| last.answered_at_ms),
            Self::Answered {
                last_answered_at_ms,
                ..
            } => *last_answered_at_ms,
            _ => None,
        }
    }

    fn remaining_step_budget(&self) -> Option<usize> {
        match self {
            Self::Tape {
                phase: TapePhase::Replaying { cursor },
                ..
            } => Some(MAX_REMOTE_WORKFLOW_STEPS.saturating_sub(*cursor)),
            Self::Tape { .. } => Some(0),
            _ => None,
        }
    }

    fn replay_recite_snapshot(&mut self) -> Option<ReciteCandidateSnapshot> {
        let Self::Tape {
            phase: TapePhase::Replaying { .. },
            recite_snapshots,
            recite_cursor,
            ..
        } = self
        else {
            return None;
        };
        let snapshot = recite_snapshots.get(*recite_cursor)?.clone();
        *recite_cursor += 1;
        Some(snapshot)
    }

    fn record_recite_snapshot(&mut self, snapshot: ReciteCandidateSnapshot) {
        if let Self::Tape {
            phase: TapePhase::Replaying { .. },
            recite_snapshots,
            recite_cursor,
            ..
        } = self
        {
            recite_snapshots.push(snapshot);
            *recite_cursor = recite_snapshots.len();
        }
    }

    fn take_transparency_tape(&mut self) -> Option<TransparencyStepTape> {
        match self {
            Self::Tape {
                phase: TapePhase::Replaying { .. },
                transparency_tape,
                ..
            }
            | Self::Answered {
                wanted: None,
                transparency_tape,
                ..
            } => transparency_tape.take(),
            _ => None,
        }
    }

    fn restore_transparency_tape(&mut self, tape: TransparencyStepTape) {
        match self {
            Self::Tape {
                transparency_tape, ..
            }
            | Self::Answered {
                transparency_tape, ..
            } => {
                *transparency_tape = Some(tape);
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use tearleads_client::ports::HttpMethod;

    use super::*;

    fn request(method: HttpMethod, url: &str) -> HttpRequest {
        HttpRequest {
            method,
            url: url.to_owned(),
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    fn answer(request: &HttpRequest, status: u16) -> RecordedHttpStep {
        RecordedHttpStep {
            answered_at_ms: u64::from(status),
            request_digest: http_request_digest(request),
            mutating: is_mutating_http_request(request),
            response: Ok(HttpResponse {
                status,
                headers: Vec::new(),
                body: Vec::new(),
            }),
        }
    }

    #[test]
    fn answers_belong_to_requests_whatever_the_order() {
        let [a, b, c] = ["/a", "/b", "/c"].map(|url| request(HttpMethod::Get, url));
        let mut port = StepHttpPort::answered(vec![answer(&a, 201), answer(&b, 202)]);
        assert_eq!(port.answered_at_ms(), None);
        assert_eq!(port.send(&b).unwrap().status, 202);
        assert_eq!(port.answered_at_ms(), Some(202));
        assert_eq!(port.send(&a).unwrap().status, 201);
        assert_eq!(port.answered_at_ms(), Some(201));
        assert!(port.send(&c).is_err());
        assert_eq!(port.answered_at_ms(), None);
        assert!(port.send(&a).is_err(), "nothing is answered after a gap");
        let (answers, wanted) = port.into_answers();
        assert_eq!(answers.len(), 2);
        assert_eq!(wanted, Some(c), "asks for the first one it lacks");
    }

    /// Each repetition sees the same time at the same step, whenever it runs.
    #[test]
    fn a_repeated_answer_brings_its_time() {
        let [a, b, c] = ["/a", "/b", "/c"].map(|url| request(HttpMethod::Get, url));
        for answers in [vec![], vec![201], vec![201, 202]] {
            let recorded = [&a, &b].into_iter().zip(&answers);
            let recorded = recorded.map(|(asked, status)| answer(asked, *status));
            let mut port = StepHttpPort::tape(recorded.collect());
            assert_eq!(port.answered_at_ms(), None);
            for (asked, status) in [&a, &b].into_iter().zip(&answers) {
                assert_eq!(port.send(asked).unwrap().status, *status);
                assert_eq!(port.answered_at_ms(), Some(u64::from(*status)));
            }
            assert!(port.send(&c).is_err(), "{answers:?}");
        }
    }

    #[test]
    fn server_state_changes_at_most_once() {
        let first = request(HttpMethod::Post, "/pairing");
        let mut port = StepHttpPort::answered(vec![answer(&first, 201)]);
        assert_eq!(port.send(&first).unwrap().status, 201);
        assert!(port.send(&request(HttpMethod::Post, "/other")).is_err());
        assert_eq!(port.into_answers().1, None);
    }

    /// Replay budget follows the current cursor rather than total recorded answers
    /// so every replay pass makes the same stop/continue decision at each step.
    #[test]
    fn remaining_step_budget_follows_replay_cursor_not_completed_len() {
        let [a, b, c] = ["/a", "/b", "/c"].map(|url| request(HttpMethod::Get, url));
        let mut short = StepHttpPort::tape(vec![answer(&a, 200)]);
        let mut longer = StepHttpPort::tape(vec![answer(&a, 200), answer(&b, 200)]);
        assert_eq!(
            short.remaining_step_budget(),
            Some(MAX_REMOTE_WORKFLOW_STEPS)
        );
        assert_eq!(
            longer.remaining_step_budget(),
            Some(MAX_REMOTE_WORKFLOW_STEPS)
        );
        let _ = short.send(&a).unwrap();
        let _ = longer.send(&a).unwrap();
        assert_eq!(
            short.remaining_step_budget(),
            Some(MAX_REMOTE_WORKFLOW_STEPS - 1)
        );
        assert_eq!(
            longer.remaining_step_budget(),
            Some(MAX_REMOTE_WORKFLOW_STEPS - 1)
        );
        assert!(short.send(&c).is_err());
        assert_eq!(short.remaining_step_budget(), Some(0));
    }

    #[test]
    fn recite_snapshot_ignored_once_tape_has_captured_or_diverged() {
        let [a, b] = ["/a", "/b"].map(|url| request(HttpMethod::Get, url));
        let snap = ReciteCandidateSnapshot {
            candidates: vec![(
                "ctr-1".to_owned(),
                vec!["ctr-0".to_owned(), "ctr-1".to_owned()],
            )],
            unsynced_structural_ids: Vec::new(),
        };
        // Captured phase must neither record nor replay snapshots.
        let mut captured = StepHttpPort::tape_with_recite(Vec::new(), vec![snap.clone()]);
        assert!(captured.send(&a).is_err());
        assert_eq!(captured.replay_recite_snapshot(), None);
        captured.record_recite_snapshot(snap.clone());
        let (_, recorded, phase) = captured.into_tape_parts_with_recite();
        assert!(matches!(phase, TapePhase::Captured(_)));
        assert_eq!(recorded.len(), 1);

        // Diverged phase must likewise ignore record/replay calls.
        let mut diverged =
            StepHttpPort::tape_with_recite(vec![answer(&a, 200)], vec![snap.clone()]);
        assert!(diverged.send(&b).is_err());
        assert_eq!(diverged.replay_recite_snapshot(), None);
        diverged.record_recite_snapshot(snap);
        let (_, recorded, phase) = diverged.into_tape_parts_with_recite();
        assert!(matches!(phase, TapePhase::Diverged));
        assert_eq!(recorded.len(), 1);
    }
}
