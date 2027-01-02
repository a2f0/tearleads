//! The server answers for several folders or documents at once. One that does not hold up is
//! left out, and the others count.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::cell::Cell;
use tearleads_core::canonical::StringSet;

use serde_json::Value;
use tearleads_client::ports::{HttpRequest, HttpResponse};
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::KeyingVerificationCode;

use crate::admin::tests::admin_group_commit_fixtures::{BOB, ORG, SIGNED_AT};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::tests::sync_container_query_helpers::{
    encode_container_query_response, encode_document_query_response,
};
use crate::sync::tests::sync_container_test_helpers::{DynamicMockHttp, authed_mock_client};
use crate::sync::tests::sync_transport_tests::json_resp;

use crate::sync::SyncError;
use crate::sync::proj::projections_wire::HeldProjectionCitations;
use crate::sync::runner::executor_trust::NoopRng;
use crate::sync::steps::policy::step_projection::FetchVerifiedProjectionStep;
use crate::sync::steps::policy::step_projection_checkpoints::accept_container_projection;
use crate::sync::steps::repair::step_recipient_refresh_fixtures::CLOCK;
use crate::sync::steps::repair::step_recipient_refresh_identity_tests::Here;
use crate::sync::steps::step_http::run_step_machine_blocking;
use crate::sync::transport::lane_ports::SyncLanePorts;
use crate::sync::trust::held_people_fixtures::{
    FOLDER, Person, rekeyed_by, rekeyed_in, shared_by, two_danas,
};
use crate::sync::trust::invented_signer_tests::two_bobs;
use crate::sync::trust::served_organization_tests::DOCUMENT;

impl Here {
    /// Reads what `step` asks for. Another lane accepts `newer`, which Alice signed, while the
    /// server's first answer is on its way.
    pub(in crate::sync) fn read_while(
        &mut self,
        mut step: FetchVerifiedProjectionStep,
        mut newer: Option<&Value>,
        answer: impl Fn(&HttpRequest) -> HttpResponse,
    ) -> Result<(), SyncError> {
        let mut http = DynamicMockHttp::new(answer);
        let mut warmed = StringSet::new();
        run_step_machine_blocking(
            &mut self.lane,
            &mut SyncLanePorts::new(
                &mut self.org.storage,
                &mut authed_mock_client(&mut http, &CLOCK),
                &PureRustBulkCrypto,
                &mut NoopRng,
                &mut HeldProjectionCitations::default(),
            ),
            SIGNED_AT,
            |deps, incoming| {
                if incoming.is_some()
                    && let Some(folder) = newer.take()
                {
                    let (author, none) = (deps.exec.author(), StringMap::new());
                    let signers = deps.exec.signer_public_keys();
                    accept_container_projection(
                        deps.storage,
                        crate::sync::ServedProjectionRef::from_wire(folder),
                        author,
                        signers,
                        &none,
                        SIGNED_AT,
                    )?;
                    deps.exec.note_trust_commit();
                }
                step.step(deps, incoming, &mut warmed)
            },
        )
        .map(drop)
    }

    pub(in crate::sync) fn keeps_folder(&mut self, id: &str) -> bool {
        let storage = &mut self.org.storage;
        let kept = self.lane.cached_container_projection(storage, id);
        kept.unwrap().is_some()
    }
}

/// The server's answer for all of `documents`.
pub(in crate::sync) fn answer_for(documents: &[&Value]) -> HttpResponse {
    let mut answers = documents.iter().map(|document| {
        let answer = encode_document_query_response(document);
        serde_json::from_slice::<Value>(&answer.body).unwrap()
    });
    let mut all = answers.next().unwrap();
    for mut other in answers {
        let bundles = other["bundles"].as_object_mut().unwrap();
        all["bundles"].as_object_mut().unwrap().append(bundles);
        let results = other["results"].as_array_mut().unwrap();
        all["results"].as_array_mut().unwrap().append(results);
    }
    json_resp(200, &all)
}

/// Bob changed two folders. The server sends two more, which a made-up Dana changed.
#[test]
fn a_folder_that_does_not_hold_up_does_not_hold_up_the_others() {
    const GOOD: &str = "ctr-good";
    const BAD: [&str; 2] = ["ctr-bad-1", "ctr-bad-2"];
    let [bob, _] = two_bobs();
    let [dana, invented] = two_danas(ORG);
    for order in ["bad ones first", "good one first"] {
        let mut here = Here::new();
        let group = here.group_with(&bob);
        let [asked_for, good] = [FOLDER, GOOD].map(|id| {
            let folder = group.folder(id, &here.alice);
            rekeyed_in(&group.policies(), &bob, &folder, &[&here.alice])
        });
        let changed_by = |it: &Person, id: &str| {
            let shared = shared_by(&here.alice, id, &dana.actor);
            rekeyed_by(&it.actor, &shared, [&here.alice, &it.actor])
        };
        let forged = BAD.map(|id| changed_by(&invented, id));
        let honest = BAD.map(|id| changed_by(&dana, id));
        let mut served = vec![&asked_for, &forged[0], &forged[1], &good];
        let mut ids = vec![BAD[0].to_owned(), BAD[1].to_owned(), GOOD.to_owned()];
        if order == "good one first" {
            served.reverse();
            ids.reverse();
        }

        // The next pass counts on, and adds no entry.
        for pass in 1..=2 {
            let step = FetchVerifiedProjectionStep::container_batch(FOLDER, ids.clone());
            here.read_while(step, None, |request| {
                let answer = group.answer(&bob, request);
                answer
                    .or_else(|| invented.introduce(request))
                    .unwrap_or_else(|| encode_container_query_response(&served))
            })
            .unwrap();
            assert!(here.stored_key(BOB).is_some(), "{order}");
            assert!(here.keeps_folder(GOOD), "{order}");
            assert!(BAD.iter().all(|id| !here.keeps_folder(id)), "{order}");
            here.assert_knows_nothing_of(dana.id(), order);
            let mut incidents = here.incidents();
            incidents.sort();
            let mismatch = KeyingVerificationCode::HashMismatch.as_str().to_owned();
            let expected = BAD.map(|id| (mismatch.clone(), Some(id.to_owned()), pass));
            assert_eq!(incidents, expected, "{order}");
        }

        // Nothing of them stays that would be in the way of the real ones.
        for (id, folder) in BAD.iter().zip(&honest) {
            let step = FetchVerifiedProjectionStep::container(*id);
            here.read_while(step, None, |request| {
                let answer = dana.introduce(request);
                answer.unwrap_or_else(|| encode_container_query_response(&[folder]))
            })
            .unwrap();
        }
        assert!(here.stored_key(dana.id()).is_some(), "{order}");
    }
}

/// Dana gave the folder a new key, and this device gets only the states of that folder. One
/// of three documents comes with those from before Alice's last change.
#[test]
fn a_document_with_an_old_public_folder_does_not_hold_up_the_others() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let readers = [&here.alice, &dana.actor];
    let folder = here.folder_shared_with(&dana.actor);
    let known = rekeyed_by(&here.alice, &folder, readers);
    let newest = rekeyed_by(&dana.actor, &known, readers);
    let [first, old, good] = [
        (DOCUMENT, &newest),
        ("doc-old", &folder),
        ("doc-good", &newest),
    ]
    .map(|(id, present)| here.document_beside(id, &here.alice, &folder, present));
    here.has_verified(&known);

    let ids = ["doc-old", "doc-good"].map(str::to_owned);
    let step = FetchVerifiedProjectionStep::document_batch(DOCUMENT, ids.to_vec());
    here.read_while(step, None, |request| {
        let answer = dana.introduce(request);
        answer.unwrap_or_else(|| answer_for(&[&first, &old, &good]))
    })
    .unwrap();
    assert!(here.stored_key(dana.id()).is_some());
    assert!(here.lane.has_prefetched_doc_projection("doc-good"));
    assert!(!here.lane.has_prefetched_doc_projection("doc-old"));
    // It is read alone next, and that decides whether the server is at fault.
    assert_eq!(here.incidents(), []);
}

/// Dana made the document. Another lane reads Alice's last change of its public folder while
/// the server's answer with the state before that is on its way. Nobody is at fault, so the
/// server is asked again.
#[test]
fn a_document_whose_public_folder_was_overtaken_is_read_again() {
    let mut here = Here::new();
    let [dana, _] = two_danas(ORG);
    let readers = [&here.alice, &dana.actor];
    let folder = here.folder_shared_with(&dana.actor);
    let newest = rekeyed_by(&here.alice, &folder, readers);
    let served = [&folder, &newest]
        .map(|present| here.document_beside(DOCUMENT, &dana.actor, &folder, present));
    let queries = Cell::new(0);
    let step = FetchVerifiedProjectionStep::document(DOCUMENT);
    here.read_while(step, Some(&newest), |request| {
        dana.introduce(request).unwrap_or_else(|| {
            queries.set(queries.get() + 1);
            encode_document_query_response(&served[queries.get() - 1])
        })
    })
    .unwrap();
    assert_eq!(queries.get(), 2);
    assert_eq!(here.incidents(), []);
    assert!(here.stored_key(dana.id()).is_some());
}
