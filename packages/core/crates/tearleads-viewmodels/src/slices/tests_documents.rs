use super::documents::{
    AttributionPreviousSource, AttributionReadEvent, AttributionReadState, ContactAddressEvent,
    ContactAddressState, transition_attribution_read, transition_contact_address_creation,
};

#[test]
fn attribution_read_lifecycle_and_stale_guards() {
    let t = transition_attribution_read(
        AttributionReadState::Idle,
        AttributionReadEvent::Request {
            has_request: true,
            same_scope: false,
        },
    );
    assert_eq!(
        t.state,
        AttributionReadState::Loading {
            prior_settled: false,
        }
    );
    assert_eq!(t.previous_source, AttributionPreviousSource::None);
    assert!(t.use_event_request && t.changed);

    let ready =
        transition_attribution_read(t.state, AttributionReadEvent::Loaded { same_request: true });
    assert_eq!(ready.state, AttributionReadState::Ready);
    assert!(ready.use_event_result && ready.changed);

    let replacement = transition_attribution_read(
        ready.state,
        AttributionReadEvent::Request {
            has_request: true,
            same_scope: false,
        },
    );
    assert_eq!(
        replacement.state,
        AttributionReadState::Loading {
            prior_settled: false,
        }
    );
    assert!(
        !transition_attribution_read(
            replacement.state,
            AttributionReadEvent::Loaded {
                same_request: false,
            },
        )
        .changed
    );
    assert!(
        !transition_attribution_read(
            replacement.state,
            AttributionReadEvent::Failed {
                same_request: false,
                same_scope: true,
            },
        )
        .changed
    );
    let failed = transition_attribution_read(
        replacement.state,
        AttributionReadEvent::Failed {
            same_request: true,
            same_scope: true,
        },
    );
    assert_eq!(failed.state, AttributionReadState::Unavailable);
    assert_eq!(failed.previous_source, AttributionPreviousSource::None);

    for settled in [
        AttributionReadState::Idle,
        AttributionReadState::Ready,
        AttributionReadState::Unavailable,
    ] {
        assert!(
            !transition_attribution_read(
                settled,
                AttributionReadEvent::Loaded { same_request: true },
            )
            .changed
        );
        assert!(
            !transition_attribution_read(
                settled,
                AttributionReadEvent::Failed {
                    same_request: true,
                    same_scope: true,
                },
            )
            .changed
        );
        let reset = transition_attribution_read(
            settled,
            AttributionReadEvent::Request {
                has_request: false,
                same_scope: false,
            },
        );
        assert_eq!(reset.state, AttributionReadState::Idle);
        assert!(reset.changed);
    }
}

#[test]
fn attribution_read_refresh_table_preserves_scope_prior() {
    let rows: &[(AttributionReadState, bool, bool, AttributionPreviousSource)] = &[
        (
            AttributionReadState::Idle,
            true,
            false,
            AttributionPreviousSource::None,
        ),
        (
            AttributionReadState::Ready,
            true,
            true,
            AttributionPreviousSource::StateResult,
        ),
        (
            AttributionReadState::Ready,
            false,
            false,
            AttributionPreviousSource::None,
        ),
        (
            AttributionReadState::Loading {
                prior_settled: true,
            },
            true,
            true,
            AttributionPreviousSource::StatePrevious,
        ),
        (
            AttributionReadState::Loading {
                prior_settled: false,
            },
            true,
            false,
            AttributionPreviousSource::None,
        ),
        (
            AttributionReadState::Loading {
                prior_settled: true,
            },
            false,
            false,
            AttributionPreviousSource::None,
        ),
        (
            AttributionReadState::Unavailable,
            true,
            true,
            AttributionPreviousSource::StatePrevious,
        ),
        (
            AttributionReadState::Unavailable,
            false,
            false,
            AttributionPreviousSource::None,
        ),
    ];
    for &(state, same_scope, expected_settled, expected_prev) in rows {
        let loading = transition_attribution_read(
            state,
            AttributionReadEvent::Request {
                has_request: true,
                same_scope,
            },
        );
        assert_eq!(
            loading.state,
            AttributionReadState::Loading {
                prior_settled: expected_settled,
            }
        );
        assert_eq!(loading.previous_source, expected_prev);
        let on_fail = transition_attribution_read(
            loading.state,
            AttributionReadEvent::Failed {
                same_request: true,
                same_scope: true,
            },
        );
        assert_eq!(on_fail.state, AttributionReadState::Unavailable);
        assert_eq!(
            on_fail.previous_source,
            if expected_settled {
                AttributionPreviousSource::StatePrevious
            } else {
                AttributionPreviousSource::None
            }
        );
        let on_load = transition_attribution_read(
            loading.state,
            AttributionReadEvent::Loaded { same_request: true },
        );
        assert_eq!(on_load.state, AttributionReadState::Ready);
    }
}

#[test]
fn contact_address_creation_lifecycle_and_patch_accumulation() {
    let fields = vec![
        ("street".to_owned(), "Original".to_owned()),
        ("postalCode".to_owned(), "00123".to_owned()),
    ];
    let edited = vec![
        ("street".to_owned(), "Edited".to_owned()),
        ("postalCode".to_owned(), "00123".to_owned()),
    ];
    let (unconfirmed, changed) = transition_contact_address_creation(
        ContactAddressState::Creating,
        ContactAddressEvent::Returned {
            id: "original-id".to_owned(),
            fields: fields.clone(),
        },
    );
    assert!(changed);
    let (identified, changed) = transition_contact_address_creation(
        unconfirmed,
        ContactAddressEvent::Reconciled { exists: true },
    );
    assert!(changed);
    assert!(
        !transition_contact_address_creation(
            identified.clone(),
            ContactAddressEvent::Returned {
                id: "dup".to_owned(),
                fields: fields.clone(),
            },
        )
        .1
    );

    let (updating, changed) = transition_contact_address_creation(
        identified.clone(),
        ContactAddressEvent::Edit { fields: edited },
    );
    assert!(changed);
    let ContactAddressState::Updating { ref patch, .. } = updating else {
        panic!("expected updating");
    };
    assert_eq!(patch, &vec![("street".to_owned(), "Edited".to_owned())]);

    let (retry, changed) = transition_contact_address_creation(
        updating,
        ContactAddressEvent::Edit {
            fields: fields.clone(),
        },
    );
    assert!(changed);
    let ContactAddressState::Updating { ref patch, .. } = retry else {
        panic!("expected updating");
    };
    assert_eq!(patch, &vec![("street".to_owned(), "Original".to_owned())]);

    let (saved, changed) = transition_contact_address_creation(retry, ContactAddressEvent::Saved);
    assert!(changed && saved == identified);
    let (noop_edit, _) =
        transition_contact_address_creation(saved, ContactAddressEvent::Edit { fields });
    let ContactAddressState::Updating { ref patch, .. } = noop_edit else {
        panic!("expected updating");
    };
    assert_eq!(patch, &Vec::new());
}

#[test]
fn contact_address_creation_reconciliation_and_refusal_guards() {
    let fields = vec![("street".to_owned(), "Original".to_owned())];
    let (unconfirmed, _) = transition_contact_address_creation(
        ContactAddressState::Creating,
        ContactAddressEvent::Returned {
            id: "possibly-pending".to_owned(),
            fields: fields.clone(),
        },
    );
    assert!(
        !transition_contact_address_creation(
            unconfirmed.clone(),
            ContactAddressEvent::Edit {
                fields: fields.clone(),
            },
        )
        .1
    );
    assert!(
        !transition_contact_address_creation(unconfirmed.clone(), ContactAddressEvent::Saved).1
    );
    assert_eq!(
        transition_contact_address_creation(
            unconfirmed,
            ContactAddressEvent::Reconciled { exists: false },
        ),
        (ContactAddressState::Creating, true)
    );
    assert!(
        !transition_contact_address_creation(
            ContactAddressState::Creating,
            ContactAddressEvent::Edit {
                fields: fields.clone(),
            },
        )
        .1
    );
    assert!(
        !transition_contact_address_creation(
            ContactAddressState::Creating,
            ContactAddressEvent::Saved,
        )
        .1
    );
    let (refused, changed) = transition_contact_address_creation(
        ContactAddressState::Creating,
        ContactAddressEvent::Refused,
    );
    assert!(changed && refused == ContactAddressState::Refused);
    for ignored in [
        ContactAddressEvent::Edit {
            fields: fields.clone(),
        },
        ContactAddressEvent::Saved,
        ContactAddressEvent::Reconciled { exists: true },
        ContactAddressEvent::Returned {
            id: "ignored".to_owned(),
            fields,
        },
    ] {
        assert!(!transition_contact_address_creation(refused.clone(), ignored).1);
    }
    assert_eq!(
        transition_contact_address_creation(refused, ContactAddressEvent::Retry),
        (ContactAddressState::Creating, true)
    );
}
