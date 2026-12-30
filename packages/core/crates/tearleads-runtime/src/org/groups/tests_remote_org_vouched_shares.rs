//! A folder is shared with somebody who gave no identity link. The engine asks the
//! organization who they are before it reads their devices.

use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::org_identity_pins::get_effective_user_identity_pin;

use super::*;
use crate::sync::tests_sync_credentials_device::run_sql;

impl Installs {
    /// Asks for Alice's folder to be shared with Bob.
    pub(super) fn ask_to_share(&mut self) -> Value {
        self.device.sign_in();
        let bob = json!({ "subjectId": BOB_ID, "accessLevel": "read" });
        self.device.ask_access("share", &bob)
    }

    /// The answer to a change that the engine does not send, as nobody has said who Bob is,
    /// and which incidents are recorded.
    pub(super) fn refused(&mut self, asked: Value) -> (Value, Vec<(String, String)>) {
        let result = self.serve(asked);
        assert_eq!(result["ok"], true, "{result}");
        let storage = &mut HostStoragePort::new(&self.device.host);
        assert_eq!(
            get_effective_user_identity_pin(storage, API, Some(ORG_ID), BOB_ID).unwrap(),
            None
        );
        let incidents = list_security_incidents(storage, 10).unwrap();
        let seen = incidents.into_iter().map(|it| (it.code, it.operation));
        (result["data"].clone(), seen.collect())
    }
}

/// The server answers with what is new since the list that this device had at first, also if
/// it reads a newer one before the share is sent.
#[test]
fn a_member_whom_the_others_vouch_for_gets_a_folder() {
    let mut installs = Installs::new(Some("active"));
    let known = format!("cursor-{}", installs.changes);
    let asked = installs.ask_to_share();
    for sql in [
        "UPDATE organization_read_model_state SET cursor = 'newer'",
        "UPDATE organization_read_model_requesters SET applied_cursor = 'newer'",
    ] {
        run_sql(&installs.device.host, sql);
    }
    let share = installs.serve(asked);
    let since = format!("/share?readModelCursor={known}");
    assert!(installs.sent_to.ends_with(&since), "{}", installs.sent_to);
    let wraps = share["wraps"].as_array().unwrap();
    let to_bob = wraps.iter().find(|wrap| wrap["recipientId"] == BOB_ID);
    let key = &to_bob.unwrap()["recipientKeyFingerprint"];
    let of_bob = hex_lower(&sha256_bytes(&installs.bobs_keys.encap_key));
    assert_eq!(*key, of_bob);
}

#[test]
fn nobody_vouches_for_a_stranger() {
    let mut installs = Installs::new(None);
    let asked = installs.ask_to_share();
    let (answer, incidents) = installs.refused(asked);
    assert_eq!(answer, json!({ "status": "unvouched" }));
    assert_eq!(incidents, []);
}

/// The members signed for Bob's keys, and the server sends others.
#[test]
fn made_up_keys_get_no_folder_and_are_recorded() {
    let mut installs = Installs::new(Some("active"));
    installs.posing = Some(gen_keys(0xe1));
    let asked = installs.ask_to_share();
    let (answer, incidents) = installs.refused(asked);
    assert_eq!(answer["status"], "refused", "{answer}");
    let code = answer["code"].as_str().unwrap().to_owned();
    assert!(!answer["error"].as_str().unwrap().is_empty(), "{answer}");
    let operation = "container.share.roster_vouch".to_owned();
    assert_eq!(incidents, [(code, operation)]);
}
