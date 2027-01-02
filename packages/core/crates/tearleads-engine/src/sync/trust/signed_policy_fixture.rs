//! Policies that one person signs, as the server serves them.

#![allow(clippy::unwrap_used)]

use std::slice;

use serde_json::{Value, json};

use crate::admin::policy_mutations::SignPrincipalPolicyInput;
use crate::admin::policy_mutations_ops::sign_policy_with_new_key;
use crate::admin::policy_types::{
    MemberEncryptionTarget, PrincipalHeadRef, PrincipalProjectionEntry, PrincipalSigner,
    SignedPrincipalPolicyOutput,
};
use crate::admin::tests::admin_policy_history_tests::{chain_entry, wire_state};
use crate::sync::mutations::{ContainerMutationAuthor, UserEncryptionTarget};
use crate::sync::trust::recipient_checkpoints::RecipientCheckpoints;
use crate::test_support::TestRng;

/// A policy to sign. Its only member is the admin who signs it, or nobody if an admin of
/// `external_authority` does.
pub(crate) struct PolicyDraft<'a> {
    principal: (&'a str, &'a str),
    version: u64,
    key_epoch: u64,
    previous: Option<&'a str>,
    external_authority: Option<&'a PrincipalHeadRef>,
}

impl<'a> PolicyDraft<'a> {
    pub(crate) const fn first(principal_type: &'a str, principal_id: &'a str) -> Self {
        Self {
            principal: (principal_type, principal_id),
            version: 1,
            key_epoch: 1,
            previous: None,
            external_authority: None,
        }
    }

    /// The policy after `previous`, with a new key.
    pub(crate) const fn after(previous: &'a PrincipalHeadRef) -> Self {
        Self {
            principal: (
                previous.principal_type.as_str(),
                previous.principal_id.as_str(),
            ),
            version: previous.version + 1,
            key_epoch: previous.key_epoch + 1,
            previous: Some(previous.state_hash.as_str()),
            external_authority: None,
        }
    }

    /// The policy without members, which an admin of `authority` may sign.
    pub(crate) const fn authorized_by(mut self, authority: &'a PrincipalHeadRef) -> Self {
        self.external_authority = Some(authority);
        self
    }

    /// Signs the policy as `author`, with a key that `seed` gives, wrapped for `target`.
    pub(crate) fn sign(
        &self,
        seed: u8,
        author: &ContainerMutationAuthor,
        target: &UserEncryptionTarget,
    ) -> SignedPrincipalPolicyOutput {
        let member = PrincipalProjectionEntry {
            user_id: author.signer_user_id.clone(),
            role: "admin".to_owned(),
            identity_bundle_fingerprint: "a".repeat(64),
        };
        let target = MemberEncryptionTarget {
            user_id: target.user_id.clone(),
            user_device_state_hash: target.user_device_state_hash.clone(),
            user_key_epoch: u64::from(target.user_key_epoch),
            public_key: target.public_key.clone(),
        };
        let (members, targets) = match self.external_authority {
            None => (slice::from_ref(&member), slice::from_ref(&target)),
            Some(_) => (&[][..], &[][..]),
        };
        let (principal_type, principal_id) = self.principal;
        let payload = format!("sealed-{principal_id}-v{}", self.version);
        let signed_at = "2026-04-07T00:00:00.000Z";
        sign_policy_with_new_key(
            &mut TestRng(seed),
            &PrincipalSigner {
                user_id: &author.signer_user_id,
                device_id: "root",
                signing_public_key: &author.signer_public_key,
                signing_secret_key: &author.signer_secret_key,
                checkpoints: RecipientCheckpoints::none(),
            },
            &SignPrincipalPolicyInput {
                version: self.version,
                prev_state_hash: self.previous,
                key_epoch: self.key_epoch - 1,
                external_authority: self.external_authority,
                ..SignPrincipalPolicyInput::first(
                    principal_type,
                    principal_id,
                    &payload,
                    members,
                    signed_at,
                )
            },
            targets,
        )
        .unwrap()
    }
}

/// The server's answer for a principal whose policy is `policy` and was each of `previous`.
pub(crate) fn served_policy(
    policy: &SignedPrincipalPolicyOutput,
    previous: &[&SignedPrincipalPolicyOutput],
) -> Value {
    json!({
        "principalType": policy.head.principal_type,
        "principalId": policy.head.principal_id,
        "currentState": wire_state(policy),
        "currentPayload": policy.request_json["encryptedPayload"],
        "currentProjection": policy.request_json["projection"],
        "currentGrants": policy.request_json["grants"],
        "currentMemberEnvelopes": member_envelopes(policy),
        "previousStates": Vec::from_iter(previous.iter().map(|policy| chain_entry(policy))),
    })
}

/// The server's answer for the wrapped keys of `policy`.
pub(crate) fn member_envelopes(policy: &SignedPrincipalPolicyOutput) -> Value {
    json!({
        "principalType": policy.head.principal_type,
        "principalId": policy.head.principal_id,
        "epoch": policy.head.key_epoch,
        "stateHash": policy.head.state_hash,
        "envelopes": policy.request_json["memberEnvelopes"],
    })
}

/// A folder of `org-1` that cites `head`.
pub(crate) fn citing_folder(head: &PrincipalHeadRef) -> Value {
    json!({
        "path": [{ "state": {
            "organizationId": "org-1",
            "referencedPrincipalHeads": [head.to_json()],
        }}],
    })
}
