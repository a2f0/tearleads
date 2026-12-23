//! The `container.delete` methods of `ContainerKeyingService`.

use tearleads_proto::v1::{
    ContainerDeleteBody, NormalizeContainerDeleteBodyRequest, NormalizeContainerDeleteBodyResponse,
    VerifyContainerDeleteEventRequest, VerifyContainerDeleteEventResponse,
    normalize_container_delete_body_response, verify_container_delete_event_response,
};

use crate::CoreError;
use crate::keying::container::grants::{
    ContainerDeleteAccessEventBody, verify_container_delete_event,
};
use crate::keying::{read_artifact, read_artifacts};

pub(super) fn normalize_body(
    request: &NormalizeContainerDeleteBodyRequest,
) -> Result<NormalizeContainerDeleteBodyResponse, CoreError> {
    use normalize_container_delete_body_response::Outcome;
    let answer = read_artifact(request.body.as_ref(), "body", |body| {
        let hashes =
            ContainerDeleteAccessEventBody::normalize(body)?.authorizing_container_manifest_hashes;
        Ok(ContainerDeleteBody {
            authorizing_container_manifest_hashes: hashes.into_iter().map(str::to_owned).collect(),
        })
    })?;
    let outcome = answer.map_or_else(|refusal| Outcome::Refusal(refusal.into()), Outcome::Value);
    Ok(NormalizeContainerDeleteBodyResponse {
        outcome: Some(outcome),
    })
}

pub(super) fn verify_event(
    request: &VerifyContainerDeleteEventRequest,
) -> Result<VerifyContainerDeleteEventResponse, CoreError> {
    use verify_container_delete_event_response::Outcome;
    let answer = read_artifacts(
        [
            (request.body.as_ref(), "body"),
            (request.evidence.as_ref(), "evidence"),
        ],
        |[body, evidence]| verify_container_delete_event(body, evidence),
    )?;
    let outcome = answer.map_or_else(
        |refusal| Outcome::Refusal(refusal.into()),
        |()| Outcome::Held(true),
    );
    Ok(VerifyContainerDeleteEventResponse {
        outcome: Some(outcome),
    })
}

#[cfg(test)]
#[path = "keying_container_delete_tests.rs"]
mod tests;
