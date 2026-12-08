//! Bounded streaming primitives for oversized principal-policy artifacts:
//! projections, grants, member envelopes, and external authorities.
//!
//! Dispatched through the single `StepPrincipalPolicy` RPC by `input.kind` so
//! oversized collections verify in Rust without duplicating verification logic
//! in TypeScript or adding per-step protobuf message overhead.

use std::borrow::Cow;

use super::super::PrincipalStateMember;
use super::super::collection::{RunError, normalize_run, out_of_order, write_items};
use super::super::items::{Normalized, PrincipalCollectionKind};
use super::same_number;
use crate::canonical::CanonicalJson;
use crate::hash::{
    SHA256_STREAM_STATE_LEN, sha256_bytes, sha256_stream_finalize, sha256_stream_update,
};
use crate::keying::{
    JsRecord, JsType, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, Obligations,
    refuse,
};
use crate::{CoreError, encode_lower_hex};

fn bad_step(message: &str) -> CoreError {
    CoreError::InvalidArgument(message.to_owned())
}

fn write_str(out: &mut String, text: &str) {
    CanonicalJson::String(Cow::Borrowed(text)).write_canonical(out);
}

fn push_u32(out: &mut String, mut value: u32) {
    let mut digits = [b'0'; 10];
    let mut len = 0;
    loop {
        if let Some(slot) = digits.get_mut(len) {
            *slot = b'0' + u8::try_from(value % 10).unwrap_or(0);
        }
        len += 1;
        value /= 10;
        if value == 0 {
            break;
        }
    }
    for byte in digits.get(..len).unwrap_or_default().iter().rev() {
        out.push(char::from(*byte));
    }
}

fn write_strs(out: &mut String, list: &[&str]) {
    out.push('[');
    for (i, item) in list.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        write_str(out, item);
    }
    out.push(']');
}

fn write_order(out: &mut String, order: &[usize]) -> Result<(), CoreError> {
    out.push('[');
    for (i, &pos) in order.iter().enumerate() {
        let pos = u32::try_from(pos).map_err(|_| bad_step("order exceeds u32"))?;
        if i > 0 {
            out.push(',');
        }
        push_u32(out, pos);
    }
    out.push(']');
    Ok(())
}

fn decode_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    }
}

fn read_carry_state(carry: JsRecord<'_>, field: &str) -> Result<Vec<u8>, CoreError> {
    let hex = carry
        .get(field)
        .well_formed_str()
        .ok_or_else(|| bad_step("carry state required"))?;
    let (pairs, rem) = hex.as_bytes().as_chunks::<2>();
    if hex.len() != SHA256_STREAM_STATE_LEN * 2 || !rem.is_empty() {
        return Err(bad_step("carry state hex"));
    }
    pairs
        .iter()
        .map(|&[hi, lo]| {
            decode_nibble(hi)
                .zip(decode_nibble(lo))
                .map(|(h, l)| (h << 4) | l)
                .ok_or_else(|| bad_step("carry state hex"))
        })
        .collect()
}

pub(super) fn read_u32(value: JsValue<'_>, label: &str) -> Result<u32, CoreError> {
    let Some(number) = value.as_number() else {
        return Err(bad_step(label));
    };
    if !number.is_finite()
        || number < 0.0
        || number > f64::from(u32::MAX)
        || !same_number(number.trunc(), number)
    {
        return Err(bad_step(label));
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "verified above"
    )]
    Ok(number as u32)
}

fn read_bool(value: JsValue<'_>) -> Result<bool, CoreError> {
    match value.classify() {
        JsType::Undefined => Ok(false),
        JsType::Bool(flag) => Ok(flag),
        _ => Err(bad_step("expected boolean")),
    }
}

fn read_string_list(value: JsValue<'_>) -> Result<Vec<&str>, CoreError> {
    if value.is_undefined() || value.is_null() {
        return Ok(Vec::new());
    }
    value
        .as_array()
        .ok_or_else(|| bad_step("expected string array"))?
        .iter()
        .map(|item| {
            item.well_formed_str()
                .ok_or_else(|| bad_step("expected string element"))
        })
        .collect()
}

fn step_stream(
    prev: Option<&[u8]>,
    items: &[Normalized<'_>],
    more: bool,
) -> Result<String, CoreError> {
    let mut text = String::from(if prev.is_none() { "[" } else { "" });
    write_items(&mut text, items, prev.is_none());
    if !more {
        text.push(']');
    }
    if more {
        Ok(encode_lower_hex(&sha256_stream_update(
            prev.unwrap_or(&[]),
            text.as_bytes(),
        )?))
    } else {
        let digest = match prev {
            None => sha256_bytes(text.as_bytes()),
            Some(state) => sha256_stream_finalize(state, text.as_bytes())?,
        };
        Ok(encode_lower_hex(&digest))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CollectionStep {
    Projection,
    Grants,
    MemberEnvelopes,
}

impl CollectionStep {
    const fn kind(self) -> PrincipalCollectionKind {
        match self {
            Self::Projection => PrincipalCollectionKind::Projection,
            Self::Grants => PrincipalCollectionKind::Grants,
            Self::MemberEnvelopes => PrincipalCollectionKind::MemberEnvelopes,
        }
    }

    const fn primary_carry_field(self) -> &'static str {
        match self {
            Self::Projection => "projectionState",
            Self::Grants => "grantState",
            Self::MemberEnvelopes => "envelopesState",
        }
    }

    const fn secondary_carry_field(self) -> Option<&'static str> {
        match self {
            Self::Projection => Some("membershipState"),
            Self::Grants => None,
            Self::MemberEnvelopes => Some("membersState"),
        }
    }
}

#[derive(Default)]
struct StepCarry<'t> {
    primary: Option<Vec<u8>>,
    secondary: Option<Vec<u8>>,
    after: Option<&'t str>,
    count: u32,
    dup: bool,
    admins: Vec<&'t str>,
}

fn read_step_carry(mode: CollectionStep, record: JsRecord<'_>) -> Result<StepCarry<'_>, CoreError> {
    let carry_val = record.get("carry");
    if carry_val.is_undefined() || carry_val.is_null() {
        return Ok(StepCarry::default());
    }
    let carry = carry_val
        .as_record()
        .ok_or_else(|| bad_step("carry must be an object"))?;
    let primary = read_carry_state(carry, mode.primary_carry_field())?;
    let secondary = mode
        .secondary_carry_field()
        .map(|field| read_carry_state(carry, field))
        .transpose()?;
    let last_key = carry
        .get("lastKey")
        .well_formed_str()
        .ok_or_else(|| bad_step("carry lastKey required"))?;
    let count = if mode == CollectionStep::MemberEnvelopes {
        0
    } else {
        read_u32(carry.get("count"), "carry count invalid")?
    };
    let dup = mode == CollectionStep::Projection && read_bool(carry.get("duplicateSeen"))?;
    let admins = if mode == CollectionStep::Projection {
        read_string_list(carry.get("matchedAdmins"))?
    } else {
        Vec::new()
    };
    Ok(StepCarry {
        primary: Some(primary),
        secondary,
        after: Some(last_key),
        count,
        dup,
        admins,
    })
}

fn format_deferred_refusal(mode: CollectionStep, refusal: &KeyingRefusal) -> String {
    let mut out = String::from(r#"{"summary":{"refused":"#);
    if mode == CollectionStep::Grants {
        write_str(&mut out, &refusal.message);
        out.push_str("}}");
        return out;
    }
    out.push_str(r#"{"code":"#);
    match refusal.verification_code() {
        Some(code) => write_str(&mut out, code.as_str()),
        None => out.push_str("null"),
    }
    out.push_str(r#","message":"#);
    write_str(&mut out, &refusal.message);
    out.push_str("}}}");
    out
}

struct StepOutput<'a> {
    mode: CollectionStep,
    more: bool,
    order: &'a [usize],
    primary: &'a str,
    secondary: Option<&'a str>,
    last_key: Option<&'a str>,
    count: u32,
    dup: bool,
    admins: &'a [&'a str],
}

fn push_kv_str(out: &mut String, key: &str, value: &str, comma: bool) {
    if comma {
        out.push(',');
    }
    out.push('"');
    out.push_str(key);
    out.push_str(r#"":""#);
    out.push_str(value);
    out.push('"');
}

fn push_kv_u32(out: &mut String, key: &str, value: u32) {
    out.push_str(",\"");
    out.push_str(key);
    out.push_str("\":");
    push_u32(out, value);
}

fn push_dup_admins(out: &mut String, dup: bool, admins: &[&str]) {
    out.push_str(if dup {
        r#","duplicateSeen":true,"matchedAdmins":"#
    } else {
        r#","duplicateSeen":false,"matchedAdmins":"#
    });
    write_strs(out, admins);
}

fn format_step_output(o: &StepOutput<'_>) -> Result<String, CoreError> {
    let mut out = String::from("{");
    if o.mode != CollectionStep::MemberEnvelopes {
        out.push_str(r#""order":"#);
        write_order(&mut out, o.order)?;
        out.push(',');
    }
    if o.more {
        let Some(last_key) = o.last_key else {
            return Err(bad_step("non-final run must not be empty"));
        };
        out.push_str(r#""carry":{"#);
        push_kv_str(&mut out, o.mode.primary_carry_field(), o.primary, false);
        if let (Some(field), Some(val)) = (o.mode.secondary_carry_field(), o.secondary) {
            push_kv_str(&mut out, field, val, true);
        }
        out.push_str(r#","lastKey":"#);
        write_str(&mut out, last_key);
        if o.mode != CollectionStep::MemberEnvelopes {
            push_kv_u32(&mut out, "count", o.count);
        }
        if o.mode == CollectionStep::Projection {
            push_dup_admins(&mut out, o.dup, o.admins);
        }
        out.push_str("}}");
    } else {
        let sec = o.secondary.unwrap_or_default();
        out.push_str(r#""summary":{"#);
        match o.mode {
            CollectionStep::Projection => {
                push_kv_str(&mut out, "projectionRoot", o.primary, false);
                push_kv_str(&mut out, "membershipRoot", sec, true);
                push_kv_u32(&mut out, "memberCount", o.count);
                push_dup_admins(&mut out, o.dup, o.admins);
            }
            CollectionStep::Grants => {
                push_kv_str(&mut out, "grantRoot", o.primary, false);
                push_kv_u32(&mut out, "grantCount", o.count);
            }
            CollectionStep::MemberEnvelopes => {
                push_kv_str(&mut out, "envelopesRoot", o.primary, false);
                push_kv_str(&mut out, "membersRoot", sec, true);
            }
        }
        out.push_str("}}");
    }
    Ok(out)
}

fn step_collection(
    step: CollectionStep,
    record: JsRecord<'_>,
) -> Result<KeyingResult<String>, CoreError> {
    let more = read_bool(record.get("more"))?;
    let mut carry = read_step_carry(step, record)?;
    let run = match normalize_run(
        step.kind(),
        record.get("items"),
        carry.after,
        step != CollectionStep::Projection,
    ) {
        Ok(run) => run,
        Err(RunError::OutOfOrder) => return Err(out_of_order()),
        Err(RunError::Refused(refusal)) => {
            return if step == CollectionStep::Projection {
                Ok(Err(refusal))
            } else {
                Ok(Ok(format_deferred_refusal(step, &refusal)))
            };
        }
    };
    if step == CollectionStep::Projection {
        if carry
            .after
            .is_some_and(|key| run.items.first().is_some_and(|first| first.key() == key))
            || run
                .items
                .windows(2)
                .any(|pair| matches!(pair, [a, b] if a.key() == b.key()))
        {
            carry.dup = true;
        }
        let query = read_string_list(record.get("queryAdminUserIds"))?;
        for item in &run.items {
            if let Normalized::Projection(member) = item
                && member.role == "admin"
                && query.contains(&member.user_id)
                && !carry.admins.contains(&member.user_id)
            {
                carry.admins.push(member.user_id);
            }
        }
    }
    let count = if step == CollectionStep::MemberEnvelopes {
        0
    } else {
        let add = u32::try_from(run.items.len()).map_err(|_| bad_step("chunk exceeds u32"))?;
        carry
            .count
            .checked_add(add)
            .ok_or_else(|| bad_step("count overflows u32"))?
    };
    let primary = step_stream(carry.primary.as_deref(), &run.items, more)?;
    let secondary = if step.secondary_carry_field().is_some() {
        let members: Vec<Normalized<'_>> = run
            .items
            .iter()
            .map(|item| {
                Normalized::Member(PrincipalStateMember {
                    user_id: item.key(),
                })
            })
            .collect();
        Some(step_stream(carry.secondary.as_deref(), &members, more)?)
    } else {
        None
    };
    let out = format_step_output(&StepOutput {
        mode: step,
        more,
        order: &run.order,
        primary: &primary,
        secondary: secondary.as_deref(),
        last_key: run.items.last().map(Normalized::key),
        count,
        dup: carry.dup,
        admins: &carry.admins,
    })?;
    Ok(Ok(out))
}

fn step_external_authority(record: JsRecord<'_>) -> Result<KeyingResult<String>, CoreError> {
    let query = read_string_list(record.get("querySigners"))?;
    let invalid = || {
        Ok(refuse(
            KeyingVerificationCode::InvalidShape,
            "principal policy external authority is invalid",
        ))
    };
    let Some(members) = record.get("projection").as_array() else {
        return invalid();
    };
    let mut matched = Vec::new();
    for member in members.iter() {
        let Some(rec) = member.as_record() else {
            return invalid();
        };
        let (Some(uid), Some(role)) = (
            rec.get("userId").well_formed_str(),
            rec.get("role").well_formed_str(),
        ) else {
            return invalid();
        };
        if role == "admin" && query.contains(&uid) && !matched.contains(&uid) {
            matched.push(uid);
        }
    }
    let mut out = String::from(r#"{"matchedAdmins":"#);
    write_strs(&mut out, &matched);
    out.push('}');
    Ok(Ok(out))
}

/// Runs one bounded streaming step for oversized principal policy artifacts.
///
/// # Errors
///
/// [`CoreError::InvalidArgument`] for malformed step requests or out-of-order
/// collection runs.
pub fn step_principal_policy(
    input: JsValue<'_>,
    _public_keys: &[Vec<u8>],
    _obligations: &mut Obligations,
) -> Result<KeyingResult<String>, CoreError> {
    let Some(record) = input.as_record() else {
        return Err(bad_step("step input must be an object"));
    };
    let Some(kind) = record.get("kind").well_formed_str() else {
        return Err(bad_step("step kind is required"));
    };
    match kind {
        "projection" => step_collection(CollectionStep::Projection, record),
        "grants" => step_collection(CollectionStep::Grants, record),
        "member_envelopes" => step_collection(CollectionStep::MemberEnvelopes, record),
        "external_authority" => step_external_authority(record),
        _ => Err(bad_step("unknown principal policy step kind")),
    }
}
