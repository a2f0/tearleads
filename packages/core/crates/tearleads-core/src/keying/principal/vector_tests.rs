//! The principal and organization ports, held to what their TypeScript
//! answered before the core replaced it.

use super::super::*;
use crate::canonical::{CanonicalJson, parse_canonical_json};
use crate::encode_lower_hex;
use crate::keying::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, KeyingResult, Obligations};

/// The value `text` is, for a vector's answer. A test may leak what it reads.
pub(super) fn json(text: String) -> CanonicalJson<'static> {
    parse_canonical_json(Box::leak(text.into_boxed_str())).unwrap()
}

pub(super) fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// Stands in for the signature mathematics, as the vector test's stand-in
/// does: a signature or key of the wrong length is refused unasked, and every
/// other signature verifies or does not as `signatures_verify` says. Returns
/// what was asked about, or the refusal of the first that did not verify.
fn discharge<'t>(obligations: &Obligations, signatures_verify: bool) -> KeyingResult<Draft<'t>> {
    let mut asked = Vec::new();
    for obligation in obligations.as_slice() {
        if obligation.signature.len() != ML_DSA87_SIGNATURE_BYTES
            || obligation.public_key.len() != ML_DSA87_PUBLIC_KEY_BYTES
        {
            return Err(obligation.failure.clone());
        }
        asked.push(Draft::object([
            (
                "message",
                String::from_utf8(obligation.message.clone())
                    .unwrap()
                    .into(),
            ),
            (
                "signatureBytes",
                u32::try_from(obligation.signature.len()).unwrap().into(),
            ),
            (
                "publicKeyBytes",
                u32::try_from(obligation.public_key.len()).unwrap().into(),
            ),
        ]));
        if !signatures_verify {
            return Err(obligation.failure.clone());
        }
    }
    Ok(Draft::Array(asked))
}

fn verify_state(args: Arguments<'_>, signatures_verify: bool) -> KeyingResult<Draft<'_>> {
    let public_key = vec![9; args.count("publicKeyBytes")];
    let mut obligations = Obligations::new();
    let outcome = verify_signed_principal_state(args.value("state"), &public_key, &mut obligations);
    // With no signature reached, nothing is asked and the outcome answers.
    let asked = discharge(&obligations, signatures_verify)?;
    // The normalized state is the frame's fields: all but its domain.
    let frame = json(String::from_utf8(outcome?.frame()).unwrap());
    let fields = frame
        .as_object()
        .unwrap()
        .entries()
        .iter()
        .filter(|(key, _)| key != "domain")
        .map(|(key, value)| (key.clone(), Draft::Json(value.clone())))
        .collect();
    Ok(Draft::object([
        ("state", Draft::Object(fields)),
        ("asked", asked),
    ]))
}

#[test]
fn principal_states_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/principal/state.jsonl"),
        |operation, args| match operation {
            "principalStateFrame" => PrincipalState::normalize(args.value("state"))
                .map(|state| String::from_utf8(state.frame()).unwrap().into()),
            "computePrincipalStateHash" => {
                PrincipalState::normalize(args.value("state")).map(|state| hex(state.hash()))
            }
            "verifySignedPrincipalState" => verify_state(args, true),
            "verifySignedPrincipalState.signatureRefused" => verify_state(args, false),
            other => panic!("no operation {other}"),
        },
    );
    assert!(ran > 450, "{ran} vectors ran");
}

fn verify_replacement(args: Arguments<'_>, signatures_verify: bool) -> KeyingResult<Draft<'_>> {
    let public_key = vec![9; args.count("publicKeyBytes")];
    let authorization = args.value("authorization");
    let mut obligations = Obligations::new();
    let outcome = verify_organization_replacement(authorization, &public_key, &mut obligations);
    // With no signature reached, nothing is asked and the outcome answers.
    let asked = discharge(&obligations, signatures_verify)?;
    outcome?;
    Ok(Draft::object([
        ("authorization", authorization.into()),
        ("asked", asked),
    ]))
}

#[test]
fn organization_requests_answer_as_the_typescript_did() {
    let text = |frame: Vec<u8>| Draft::from(String::from_utf8(frame).unwrap());
    let ran = replay(
        include_str!("../vectors/principal/organization.jsonl"),
        |operation, args| match operation {
            "organizationReplacementSigningBytes" => {
                organization_replacement_frame(args.value("payload")).map(text)
            }
            "organizationLeaveRequestSigningBytes" => {
                organization_leave_request_frame(args.value("payload")).map(text)
            }
            "verifyOrganizationReplacementAuthorization" => verify_replacement(args, true),
            "verifyOrganizationReplacementAuthorization.signatureRefused" => {
                verify_replacement(args, false)
            }
            other => panic!("no operation {other}"),
        },
    );
    assert!(ran > 350, "{ran} vectors ran");
}
