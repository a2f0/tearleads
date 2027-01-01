//! A backup is restored while a group change waits for the server's answer.

use tearleads_client::ports::HttpResponse;

use super::*;
use crate::backup::prepared_file::PreparedFile;

struct Device {
    storage: tearleads_sqlite::NativeSqliteConnection,
    alice: TestIdentityKeys,
    scope: PrincipalMutationJournalScope,
    clock: FixedClock,
    _dir: TempTestDir,
}

impl Device {
    fn new(name: &str, alice: TestIdentityKeys, scope: PrincipalMutationJournalScope) -> Self {
        let dir = TempTestDir::new(name);
        Self {
            storage: open_chacha_db(&dir, "journal.db", 33),
            alice,
            scope,
            clock: FixedClock(1_765_000_000_000),
            _dir: dir,
        }
    }

    /// Sends `change`, and gets no answer to it. Returns what was sent.
    fn send_without_answer(&mut self, change: &AuthoredPrincipalMutation) -> Vec<u8> {
        let down = json_resp(503, &json!({ "error": "unavailable" }));
        let mut http = ScriptedHttp::new(vec![down]);
        let sent = submit_journaled_principal_mutation(
            &mut self.storage,
            &mut test_admin_client(&mut http, &self.clock, ALICE, "tok-pol"),
            &mut TestRng(29),
            &self.scope,
            change,
            JournalSigningKeypair {
                public_key: &self.alice.dsa_pk,
                secret_key: &self.alice.dsa_sk,
            },
            None,
        );
        let sent = sent.unwrap();
        assert!(matches!(sent, JournalSubmitOutcome::OutcomeUnknown { .. }));
        http.seen.remove(0).body
    }

    /// Sends the saved change again. Returns what was sent.
    fn send_again(&mut self, answer: HttpResponse) -> (Vec<u8>, JournalRecoveryOutcome) {
        let mut http = ScriptedHttp::new(vec![answer]);
        let outcome = recover_journaled_principal_mutation(
            &mut self.storage,
            &mut test_admin_client(&mut http, &self.clock, ALICE, "tok-pol"),
            &self.scope,
            &self.alice.dsa_pk,
            None,
        );
        (http.seen.remove(0).body, outcome.unwrap())
    }

    fn saved(&mut self) -> JournalReadResult {
        read_journaled_principal_mutation(&mut self.storage, &self.scope, &self.alice.dsa_pk)
            .unwrap()
    }

    fn holds_a_policy(&mut self) -> bool {
        let rows = self.storage.exec(&SqlQuery {
            sql: r#"SELECT 1 FROM "principal_policy_bundles""#.to_owned(),
            bindings: Vec::new(),
        });
        !rows.unwrap().rows.is_empty()
    }
}

/// Alice's device, one of an earlier time, and both of her changes.
fn devices() -> (
    Device,
    Device,
    [AuthoredPrincipalMutation; 2],
    serde_json::Value,
) {
    let keys = || TestIdentityKeys::generate(&mut TestRng(19), ALICE);
    let (scope, create, created, delete, _) = build_journal_fixture(&mut TestRng(21), &keys());
    let now = Device::new("journal-now", keys(), scope.clone());
    let earlier = Device::new("journal-earlier", keys(), scope);
    (now, earlier, [create, delete], created)
}

/// The restore leaves out the policies that the change was made against. It is sent
/// as it was signed, and stays until the server has confirmed it.
#[test]
fn a_waiting_change_outlives_a_restore() {
    let (mut now, mut earlier, [create, delete], created) = devices();
    let first = now.send_without_answer(&create);
    let _ = earlier.send_without_answer(&delete);

    PreparedFile::of(&mut earlier.storage)
        .restore_onto(&mut now.storage)
        .unwrap();
    assert!(!now.holds_a_policy());
    assert_eq!(now.saved(), JournalReadResult::Pending(create.clone()));

    for status in [503, 409] {
        let refusal = json_resp(status, &json!({ "error": "not now" }));
        let (sent, outcome) = now.send_again(refusal);
        assert_eq!(sent, first);
        assert!(matches!(
            outcome,
            JournalRecoveryOutcome::OutcomeUnknown { .. }
        ));
        assert_eq!(now.saved(), JournalReadResult::Pending(create.clone()));
    }

    let (sent, outcome) = now.send_again(json_resp(200, &created));
    assert_eq!(sent, first);
    assert!(matches!(outcome, JournalRecoveryOutcome::Recovered { .. }));
    assert_eq!(now.saved(), JournalReadResult::Empty);
}

#[test]
fn a_restore_brings_back_no_change_to_send() {
    let (mut now, mut earlier, [_, delete], _) = devices();
    let _ = earlier.send_without_answer(&delete);
    assert_eq!(earlier.saved(), JournalReadResult::Pending(delete));
    PreparedFile::of(&mut earlier.storage)
        .restore_onto(&mut now.storage)
        .unwrap();
    assert_eq!(now.saved(), JournalReadResult::Empty);
}
