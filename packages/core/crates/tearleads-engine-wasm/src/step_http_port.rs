//! The [`HttpPort`] behind step-driven workflows. It records what a blocking
//! engine function asks for and hands it answers that already arrived.

use tearleads_client::ports::{HttpPort, HttpRequest, HttpResponse, PortError};

use crate::remote_tape::{RecordedHttpStep, http_request_digest, is_mutating_http_request};
use crate::sync_effects::STEP_HTTP_YIELD_MARKER;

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
    },
    /// Answers found by the request they belong to.
    Answered {
        answers: Vec<RecordedHttpStep>,
        wanted: Option<HttpRequest>,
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

    pub(crate) const fn tape(completed: Vec<RecordedHttpStep>) -> Self {
        Self::Tape {
            completed,
            phase: TapePhase::Replaying { cursor: 0 },
        }
    }

    pub(crate) const fn answered(answers: Vec<RecordedHttpStep>) -> Self {
        Self::Answered {
            answers,
            wanted: None,
        }
    }

    /// Returns the answers, and the first request that has none.
    pub(crate) fn into_answers(self) -> (Vec<RecordedHttpStep>, Option<HttpRequest>) {
        match self {
            Self::Answered { answers, wanted } => (answers, wanted),
            Self::Capture { captured } => (Vec::new(), captured),
            Self::Tape { .. } | Self::Replay { .. } => (Vec::new(), None),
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

    pub(crate) fn into_tape_parts(self) -> (Vec<RecordedHttpStep>, TapePhase) {
        match self {
            Self::Tape { completed, phase } => (completed, phase),
            Self::Capture { captured } => (
                Vec::new(),
                captured.map_or(TapePhase::Replaying { cursor: 0 }, TapePhase::Captured),
            ),
            Self::Replay { .. } | Self::Answered { .. } => {
                (Vec::new(), TapePhase::Replaying { cursor: 0 })
            }
        }
    }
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
            Self::Answered { answers, wanted } => {
                let digest = http_request_digest(request);
                if let Some(answer) = answers.iter().find(|a| a.request_digest == digest) {
                    return answer.response.clone();
                }
                if is_mutating_http_request(request) && answers.iter().any(|a| a.mutating) {
                    return Err(PortError::InvalidInput(
                        "remote workflow may change server state only once".to_owned(),
                    ));
                }
                *wanted = Some(request.clone());
                Err(PortError::Io(STEP_HTTP_YIELD_MARKER.to_owned()))
            }
            Self::Tape { completed, phase } => match phase {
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
        assert_eq!(port.send(&b).unwrap().status, 202);
        assert_eq!(port.send(&a).unwrap().status, 201);
        assert!(port.send(&c).is_err());
        assert!(port.send(&a).is_err(), "nothing is answered after a gap");
        let (answers, wanted) = port.into_answers();
        assert_eq!(answers.len(), 2);
        assert_eq!(wanted, Some(c), "asks for the first one it lacks");
    }

    #[test]
    fn server_state_changes_at_most_once() {
        let first = request(HttpMethod::Post, "/pairing");
        let mut port = StepHttpPort::answered(vec![answer(&first, 201)]);
        assert_eq!(port.send(&first).unwrap().status, 201);
        assert!(port.send(&request(HttpMethod::Post, "/other")).is_err());
        assert_eq!(port.into_answers().1, None);
    }
}
