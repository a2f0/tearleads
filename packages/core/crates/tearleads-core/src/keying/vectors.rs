//! Replays vectors recorded from the TypeScript verifiers.
//!
//! A vector file is written by `@tearleads/crypto`
//! (`keyingVectors.testFixtures.ts`) from the TypeScript a module here ports:
//! one JSON object a line, holding an operation's name, its arguments as the
//! artifact they cross as, and what the TypeScript answered. [`replay`] runs
//! each line through the port and holds it to that answer: the same canonical
//! JSON, or the same error class, code, and message.

use tearleads_proto::v1 as proto;

use super::limits::{ML_DSA87_PUBLIC_KEY_BYTES, ML_DSA87_SIGNATURE_BYTES};
use super::{
    Draft, JsRecord, JsValue, KeyingRefusal, KeyingRefusalKind, KeyingResult, SignatureObligation,
    read_artifact,
};
use crate::canonical::{CanonicalJson, CanonicalObject, parse_canonical_json};
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;

/// The arguments of one vector, by name.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Arguments<'t>(JsRecord<'t>);

impl<'t> Arguments<'t> {
    /// The argument `name`, or `undefined` if the vector has none.
    pub(crate) fn value(self, name: &str) -> JsValue<'t> {
        self.0.get(name)
    }

    /// The argument `name` as a record.
    pub(crate) fn record(self, name: &str) -> JsRecord<'t> {
        self.value(name)
            .as_record()
            .unwrap_or_else(|| panic!("vector argument {name} must be a record"))
    }

    /// The argument `name` as text.
    pub(crate) fn text(self, name: &str) -> &'t str {
        self.value(name)
            .as_string()
            .unwrap_or_else(|| panic!("vector argument {name} must be a string"))
            .as_str()
    }

    /// The argument `name` as a count.
    pub(crate) fn count(self, name: &str) -> usize {
        let number = self
            .value(name)
            .as_number()
            .unwrap_or_else(|| panic!("vector argument {name} must be a number"));
        format!("{number}")
            .parse()
            .unwrap_or_else(|_| panic!("vector argument {name} must be a count"))
    }
}

fn field<'j, 'a>(object: &'j CanonicalObject<'a>, key: &str) -> &'j CanonicalJson<'a> {
    object
        .get(key)
        .unwrap_or_else(|| panic!("vector line has no {key}"))
}

fn text<'j>(object: &'j CanonicalObject<'_>, key: &str) -> &'j str {
    field(object, key)
        .as_str()
        .unwrap_or_else(|| panic!("vector {key} must be a string"))
}

fn note_kind(name: &str) -> proto::JsValueKind {
    proto::JsValueKind::from_str_name(&format!("JS_VALUE_KIND_{}", name.to_uppercase()))
        .unwrap_or_else(|| panic!("vector names an unknown note kind {name}"))
}

fn decode_hex(hex: &str) -> Vec<u8> {
    let (pairs, rest) = hex.as_bytes().as_chunks::<2>();
    assert!(rest.is_empty(), "hex must spell whole bytes: {hex}");
    pairs
        .iter()
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn notes(line: &CanonicalObject<'_>) -> Vec<proto::JsValueNote> {
    let Some(notes) = line.get("notes") else {
        return Vec::new();
    };
    notes
        .as_array()
        .expect("vector notes must be an array")
        .iter()
        .map(|note| {
            let note = note.as_object().expect("a vector note must be an object");
            proto::JsValueNote {
                path: field(note, "path")
                    .as_array()
                    .expect("a note's path must be an array")
                    .iter()
                    .map(|segment| segment.as_str().expect("a path segment").to_owned())
                    .collect(),
                kind: note_kind(text(note, "kind")).into(),
                utf16: note
                    .get("utf16")
                    .map(|hex| decode_hex(hex.as_str().expect("utf16 must be hex")))
                    .unwrap_or_default(),
            }
        })
        .collect()
}

/// What the TypeScript threw, as a vector records it: class, code, message.
fn refusal_fields(refusal: &KeyingRefusal) -> [&str; 3] {
    let (kind, code) = match refusal.kind {
        KeyingRefusalKind::Verification(code) => ("verification", code.as_str()),
        KeyingRefusalKind::Error => ("error", ""),
        KeyingRefusalKind::PrincipalPolicyValidation(code) => {
            ("principal_policy_validation", code.as_str())
        }
    };
    [kind, code, &refusal.message]
}

/// Runs every vector of `file` through `run` and asserts the answer the
/// vector records. `run` gets the operation's name and its arguments, and
/// returns what the port returns as a [`Draft`]: the vector holds the
/// canonical JSON the TypeScript's value serializes to, so a value the
/// serializer refuses is recorded, and must be answered, as that refusal.
///
/// Returns how many vectors ran, so a caller can pin that the file was not
/// emptied.
pub(crate) fn replay(
    file: &str,
    run: impl for<'t> Fn(&str, Arguments<'t>) -> KeyingResult<Draft<'t>>,
) -> usize {
    let lines = file.lines().filter(|line| !line.starts_with('#'));
    lines
        .map(|line| {
            let parsed = parse_canonical_json(line).expect(line);
            let vector = parsed.as_object().expect("a vector must be an object");
            let name = text(vector, "name");
            let operation = text(vector, "op");
            let artifact = proto::ArtifactJson {
                json: field(vector, "args").to_canonical_string(),
                notes: notes(vector),
            };
            let answer = read_artifact(Some(&artifact), "args", |arguments| {
                let arguments = arguments
                    .as_record()
                    .expect("vector args must be an object");
                let value = run(operation, Arguments(arguments))?.guard("payload")?;
                Ok(value.to_canonical_string())
            })
            .unwrap_or_else(|error| panic!("{name}: {error}"));

            match (answer, vector.get("ok"), vector.get("refused")) {
                (Ok(value), Some(expected), None) => {
                    assert_eq!(value, expected.as_str().expect("ok"), "{name}");
                }
                (Err(refusal), None, Some(expected)) => {
                    let expected: Vec<&str> = expected
                        .as_array()
                        .expect("refused")
                        .iter()
                        .map(|part| part.as_str().expect("refused part"))
                        .collect();
                    assert_eq!(refusal_fields(&refusal).as_slice(), expected, "{name}");
                }
                (answer, _, _) => {
                    panic!("{name}: the port answered {answer:?}, which is not what {line} records")
                }
            }
        })
        .count()
}

/// The keys a vector spells as a length and the byte it is filled with.
pub(crate) fn public_keys(signers: JsValue<'_>) -> Vec<Vec<u8>> {
    let signers = signers.as_array().unwrap().iter();
    signers
        .map(|signer| {
            let signer = signer.as_record().unwrap();
            let number = |field| format!("{}", signer.get(field).as_number().unwrap());
            vec![
                number("publicKeyFill").parse().unwrap();
                number("publicKeyBytes").parse().unwrap()
            ]
        })
        .collect()
}

/// Stands in for the signature mathematics, as the vector test's stand-in
/// does: a signature or key of the wrong length is refused unasked, and
/// every other signature verifies or does not as `signatures_verify` says.
/// Returns what was asked about.
pub(crate) fn discharge<'t>(
    obligations: &[SignatureObligation],
    signatures_verify: bool,
) -> KeyingResult<Vec<Draft<'t>>> {
    let length = |bytes: &[u8]| u32::try_from(bytes.len()).unwrap();
    let asked: Vec<Draft<'t>> = obligations
        .iter()
        .filter(|obligation| {
            obligation.signature.len() == ML_DSA87_SIGNATURE_BYTES
                && obligation.public_key.len() == ML_DSA87_PUBLIC_KEY_BYTES
        })
        .map(|obligation| {
            let message_hash = encode_lower_hex(&sha256_bytes(&obligation.message));
            Draft::object([
                ("messageHash", message_hash.into()),
                ("signatureBytes", length(&obligation.signature).into()),
                ("publicKeyBytes", length(&obligation.public_key).into()),
            ])
        })
        .collect();
    if !signatures_verify || asked.len() != obligations.len() {
        return Err(obligations.first().unwrap().failure.clone());
    }
    Ok(asked)
}

/// What answers one operation of a vector file.
pub(crate) type Port = for<'t> fn(Arguments<'t>) -> KeyingResult<Draft<'t>>;

/// Runs every vector of `file` through the port beside its operation's name.
pub(crate) fn replay_ports(file: &str, ports: &[(&str, Port)]) -> usize {
    replay(file, |operation, args| {
        let named = ports.iter().find(|(name, _)| *name == operation);
        let (_, port) = named.unwrap_or_else(|| panic!("unknown operation {operation}"));
        port(args)
    })
}

/// Runs every vector of `file` through `verify`, which takes the body of an event
/// and the evidence for it. The vectors are all of `operation`, which answers true
/// for an event it accepts.
pub(crate) fn replay_event_verifier(
    file: &str,
    operation: &str,
    verify: impl for<'t> Fn(JsValue<'t>, JsValue<'t>) -> KeyingResult<()>,
) -> usize {
    replay(file, |recorded, args| {
        assert_eq!(recorded, operation);
        let crossing = args.record("crossing");
        verify(crossing.get("body"), crossing.get("evidence"))?;
        Ok(true.into())
    })
}
