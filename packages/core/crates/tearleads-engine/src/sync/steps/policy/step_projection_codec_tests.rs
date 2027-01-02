#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};

use super::{ProjectionTarget, build_projection_query_body, split_answers};
use crate::sync::SyncError;
use crate::sync::proj::projections_citations::{HeldProjectionCitations, ProjectionBatchFailure};

type Answer = (String, Result<Value, ProjectionBatchFailure>);

fn served(id: &str) -> Answer {
    (id.to_owned(), Ok(json!({ "of": id })))
}

fn refused(id: &str) -> Answer {
    let failure = ProjectionBatchFailure {
        status: 403,
        code: None,
        error: "Forbidden".to_owned(),
    };
    (id.to_owned(), Err(failure))
}

fn metadata_of(container_id: &str, extra: (&str, &str)) -> ProjectionTarget {
    ProjectionTarget::ContainerMetadata {
        container_id: container_id.to_owned(),
        document_id: "name-1".to_owned(),
        extra_containers: vec![(extra.0.to_owned(), extra.1.to_owned())],
    }
}

#[test]
fn an_id_that_is_missing_is_not_asked_for() {
    let (known, missing) = ("id-1".to_owned(), String::new());
    let documents = |primary_id: &String, extra: &String| ProjectionTarget::Documents {
        primary_id: primary_id.clone(),
        extra_ids: vec![extra.clone()],
    };
    let containers = |primary_id: &String, extra: &String| ProjectionTarget::Containers {
        primary_id: primary_id.clone(),
        extra_ids: vec![extra.clone()],
    };
    for (target, field) in [
        (ProjectionTarget::document(String::new()), "documentIds"),
        (documents(&known, &missing), "documentIds"),
        (documents(&missing, &known), "documentIds"),
        (ProjectionTarget::container(String::new()), "containerIds"),
        (containers(&known, &missing), "containerIds"),
        (containers(&missing, &known), "containerIds"),
        (metadata_of("", ("ctr-2", "name-2")), "containerIds"),
        (metadata_of("ctr-1", ("", "name-2")), "containerIds"),
        (metadata_of("ctr-1", ("ctr-2", "")), "containerIds"),
    ] {
        let refusal = build_projection_query_body(&target, &HeldProjectionCitations::default());
        assert_eq!(
            refusal.unwrap_err().to_string(),
            SyncError::Protocol(format!("{field} contains empty ID")).to_string(),
            "{target:?}"
        );
    }
}

/// The first ID is the one that the step is for.
#[test]
fn what_is_asked_for_comes_before_what_comes_along() {
    let target = metadata_of("ctr-1", ("ctr-2", "name-2"));
    let held = HeldProjectionCitations::default();
    let (endpoint, body, _) = build_projection_query_body(&target, &held).unwrap();
    assert_eq!(endpoint, "/containers/writer-projections/query");
    assert_eq!(
        Value::Object(body),
        json!({ "containerIds": ["ctr-1", "ctr-2"], "includeMetadataDocument": true })
    );
}

#[test]
fn only_a_refusal_of_what_was_asked_for_counts() {
    let answers = [refused("a"), served("b"), served("c")];
    assert_eq!(
        split_answers(answers.into_iter(), "b").unwrap(),
        (
            json!({ "of": "b" }),
            vec![("c".to_owned(), json!({ "of": "c" }))]
        )
    );
    let refusal = split_answers([served("a"), refused("b")].into_iter(), "b").unwrap_err();
    assert!(matches!(refusal, SyncError::HttpStatus(http) if http.status == 403));
}

#[test]
fn an_answer_without_what_was_asked_for_is_refused() {
    let refusal = split_answers([served("a")].into_iter(), "b").unwrap_err();
    assert!(refusal.to_string().contains("projection query omitted b"));
}
