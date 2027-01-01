//! The `container.delete` methods of `ContainerKeyingService`.

use tearleads_proto::v1::{
    ContainerDeleteBody, NormalizeContainerDeleteBodyRequest, NormalizeContainerDeleteBodyResponse,
    VerifyContainerDeleteEventRequest, VerifyContainerDeleteEventResponse,
};

use crate::CoreError;
use crate::handlers::answer::respond;
use crate::keying::container::grants::{
    ContainerDeleteAccessEventBody, verify_container_delete_event,
};
use crate::keying::{read_artifact, read_artifacts};

pub(super) fn normalize_body(
    request: &NormalizeContainerDeleteBodyRequest,
) -> Result<NormalizeContainerDeleteBodyResponse, CoreError> {
    read_artifact(request.body.as_ref(), "body", |body| {
        let hashes =
            ContainerDeleteAccessEventBody::normalize(body)?.authorizing_container_manifest_hashes;
        Ok(ContainerDeleteBody {
            authorizing_container_manifest_hashes: hashes.into_iter().map(str::to_owned).collect(),
        })
    })
    .map(respond)
}

pub(super) fn verify_event(
    request: &VerifyContainerDeleteEventRequest,
) -> Result<VerifyContainerDeleteEventResponse, CoreError> {
    let answer = read_artifacts(
        [
            (request.body.as_ref(), "body"),
            (request.evidence.as_ref(), "evidence"),
        ],
        |[body, evidence]| verify_container_delete_event(body, evidence),
    )?;
    Ok(respond(answer.map(|()| true)))
}

#[cfg(test)]
#[path = "keying_container_delete_tests.rs"]
mod tests;
