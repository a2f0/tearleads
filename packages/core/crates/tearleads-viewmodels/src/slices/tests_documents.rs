use super::documents::{
    ContactAddressEvent, ContactAddressState, transition_contact_address_creation,
};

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
