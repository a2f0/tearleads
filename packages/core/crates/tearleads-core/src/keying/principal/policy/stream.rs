//! Bounded streaming primitives for oversized principal-policy artifacts:
//! projections, grants, member envelopes, payloads, and external authorities.
//!
//! Dispatched through the single `StepPrincipalPolicy` RPC by `input.kind`.
//! Carries and finalized detached summaries live in [`super::stream_store`].

use std::borrow::Cow;

use super::super::PrincipalStateMember;
use super::super::collection::{RunError, normalize_run, out_of_order, write_items};
use super::super::items::Normalized;
use super::stream_chain::{step_diff, step_signer_keys};
use super::stream_store::{
    CarryState, CollectionStep, DetachedProjectionSummary, DetachedSummary, insert_carry,
    insert_summary, parse_handle_id, take_carry,
};
use crate::canonical::CanonicalJson;
use crate::hash::{sha256_bytes, sha256_stream_finalize, sha256_stream_update};
use crate::keying::{
    JsRecord, JsType, JsValue, KeyingRefusal, KeyingResult, KeyingVerificationCode, refuse,
};
use crate::{CoreError, encode_lower_hex};

pub(super) fn bad_step(message: &str) -> CoreError {
    CoreError::InvalidArgument(message.to_owned())
}

fn write_str(out: &mut String, text: &str) {
    CanonicalJson::String(Cow::Borrowed(text)).write_canonical(out);
}

fn push_u64(out: &mut String, mut value: u64) {
    let mut digits = [b'0'; 20];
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
        let pos = u64::try_from(pos).map_err(|_| bad_step("order exceeds u64"))?;
        if i > 0 {
            out.push(',');
        }
        push_u64(out, pos);
    }
    out.push(']');
    Ok(())
}

pub(super) fn format_handle_json(
    order: Option<&[usize]>,
    field: &str,
    id: u64,
) -> Result<String, CoreError> {
    let mut out = String::from("{");
    if let Some(order) = order {
        out.push_str(r#""order":"#);
        write_order(&mut out, order)?;
        out.push(',');
    }
    out.push('"');
    out.push_str(field);
    out.push_str(r#"":""#);
    push_u64(&mut out, id);
    out.push_str(r#""}"#);
    Ok(out)
}

pub(super) fn read_bool(value: JsValue<'_>) -> Result<bool, CoreError> {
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
    let Some(array) = value.as_array() else {
        return Err(bad_step("expected string array"));
    };
    let mut out = Vec::with_capacity(array.len());
    for item in array.iter() {
        let Some(text) = item.well_formed_str() else {
            return Err(bad_step("expected string element"));
        };
        out.push(text);
    }
    Ok(out)
}

pub(super) fn step_stream_bytes(
    prev: Option<&[u8]>,
    items: &[Normalized<'_>],
    more: bool,
) -> Result<(Option<Vec<u8>>, Option<String>), CoreError> {
    if more && items.is_empty() {
        return Ok((prev.map(<[u8]>::to_vec), None));
    }
    let mut text = String::from(if prev.is_none() { "[" } else { "" });
    write_items(&mut text, items, prev.is_none());
    if !more {
        text.push(']');
    }
    if more {
        let next = sha256_stream_update(prev.unwrap_or(&[]), text.as_bytes())?.to_vec();
        Ok((Some(next), None))
    } else {
        let digest = match prev {
            None => sha256_bytes(text.as_bytes()),
            Some(state) => sha256_stream_finalize(state, text.as_bytes())?,
        };
        Ok((None, Some(encode_lower_hex(&digest))))
    }
}

struct TakenCollectionCarry {
    primary: Option<Vec<u8>>,
    secondary: Option<Vec<u8>>,
    after: Option<String>,
    count: usize,
    dup: bool,
    queried: Vec<String>,
    matched: Vec<String>,
}

fn take_collection_carry(
    step: CollectionStep,
    value: JsValue<'_>,
) -> Result<TakenCollectionCarry, CoreError> {
    if value.is_undefined() || value.is_null() {
        return Ok(TakenCollectionCarry {
            primary: None,
            secondary: None,
            after: None,
            count: 0,
            dup: false,
            queried: Vec::new(),
            matched: Vec::new(),
        });
    }
    let id = parse_handle_id(value).ok_or_else(|| bad_step("invalid step carry handle"))?;
    match take_carry(id) {
        Some(CarryState::Collection {
            mode,
            primary,
            secondary,
            last_key,
            count,
            dup,
            queried,
            matched,
        }) if mode == step => Ok(TakenCollectionCarry {
            primary: Some(primary),
            secondary,
            after: Some(last_key),
            count,
            dup,
            queried,
            matched,
        }),
        _ => Err(bad_step("unknown or mismatched step carry handle")),
    }
}

fn store_deferred_refusal(
    step: CollectionStep,
    refusal: KeyingRefusal,
) -> Result<String, CoreError> {
    let summary = match step {
        CollectionStep::Projection => DetachedSummary::Projection(Err(refusal)),
        CollectionStep::Grants => DetachedSummary::Grants(Err(refusal)),
        CollectionStep::MemberEnvelopes => DetachedSummary::MemberEnvelopes(Err(refusal)),
    };
    format_handle_json(None, "summary", insert_summary(summary))
}

fn track_projection_chunk(
    carry: &mut TakenCollectionCarry,
    items: &[Normalized<'_>],
    record: JsRecord<'_>,
) -> Result<(), CoreError> {
    if carry.after.is_none() {
        carry.queried = read_string_list(record.get("queryUserIds"))?
            .into_iter()
            .map(str::to_owned)
            .collect();
    }
    if carry
        .after
        .as_deref()
        .is_some_and(|key| items.first().is_some_and(|first| first.key() == key))
        || items
            .windows(2)
            .any(|pair| matches!(pair, [a, b] if a.key() == b.key()))
    {
        carry.dup = true;
    }
    for item in items {
        if let Normalized::Projection(member) = item
            && carry.queried.iter().any(|uid| uid == member.user_id)
            && !carry
                .matched
                .as_chunks::<3>()
                .0
                .iter()
                .any(|[uid, _, _]| uid == member.user_id)
        {
            carry.matched.push(member.user_id.to_owned());
            carry
                .matched
                .push(if member.role == "admin" { "1" } else { "" }.to_owned());
            carry
                .matched
                .push(member.identity_bundle_fingerprint.to_owned());
        }
    }
    Ok(())
}

fn step_collection(
    step: CollectionStep,
    record: JsRecord<'_>,
) -> Result<KeyingResult<String>, CoreError> {
    let more = read_bool(record.get("more"))?;
    let mut carry = take_collection_carry(step, record.get("carry"))?;
    let run = match normalize_run(
        step.kind(),
        record.get("items"),
        carry.after.as_deref(),
        step != CollectionStep::Projection,
    ) {
        Ok(run) => run,
        Err(RunError::OutOfOrder) => return Err(out_of_order()),
        Err(RunError::Refused(refusal)) => {
            return Ok(Ok(store_deferred_refusal(step, refusal)?));
        }
    };
    if step == CollectionStep::Projection {
        track_projection_chunk(&mut carry, &run.items, record)?;
    }
    let count = carry
        .count
        .checked_add(run.items.len())
        .ok_or_else(|| bad_step("count overflow"))?;
    let (next_primary, final_primary) =
        step_stream_bytes(carry.primary.as_deref(), &run.items, more)?;
    let (next_secondary, final_secondary) = if step.has_secondary() {
        let members: Vec<Normalized<'_>> = run
            .items
            .iter()
            .map(|item| {
                Normalized::Member(PrincipalStateMember {
                    user_id: item.key(),
                })
            })
            .collect();
        step_stream_bytes(carry.secondary.as_deref(), &members, more)?
    } else {
        (None, None)
    };
    let order = (step != CollectionStep::MemberEnvelopes).then_some(run.order.as_slice());
    if more {
        let Some(last_key) = run.items.last().map(|item| item.key().to_owned()) else {
            return Err(bad_step("non-final run must not be empty"));
        };
        let id = insert_carry(CarryState::Collection {
            mode: step,
            primary: next_primary.unwrap_or_default(),
            secondary: next_secondary,
            last_key,
            count,
            dup: carry.dup,
            queried: carry.queried,
            matched: carry.matched,
        });
        return Ok(Ok(format_handle_json(order, "carry", id)?));
    }
    let primary_root = final_primary.unwrap_or_default();
    let summary = match step {
        CollectionStep::Projection => DetachedSummary::Projection(Ok(DetachedProjectionSummary {
            projection_root: primary_root,
            membership_root: final_secondary.unwrap_or_default(),
            member_count: count,
            duplicate_seen: carry.dup,
            queried_users: carry.queried,
            matched_triples: carry.matched,
        })),
        CollectionStep::Grants => DetachedSummary::Grants(Ok((primary_root, count))),
        CollectionStep::MemberEnvelopes => DetachedSummary::MemberEnvelopes(Ok((
            primary_root,
            final_secondary.unwrap_or_default(),
        ))),
    };
    Ok(Ok(format_handle_json(
        order,
        "summary",
        insert_summary(summary),
    )?))
}

fn step_payload(record: JsRecord<'_>) -> Result<KeyingResult<String>, CoreError> {
    let text = record
        .get("text")
        .well_formed_str()
        .ok_or_else(|| bad_step("payload text required"))?;
    let more = read_bool(record.get("more"))?;
    let carry_val = record.get("carry");
    let prev = if carry_val.is_undefined() || carry_val.is_null() {
        None
    } else {
        let id = parse_handle_id(carry_val).ok_or_else(|| bad_step("invalid payload carry"))?;
        match take_carry(id) {
            Some(CarryState::Payload(hash_state)) => Some(hash_state),
            _ => return Err(bad_step("unknown or mismatched payload carry handle")),
        }
    };
    if more {
        let next = sha256_stream_update(prev.as_deref().unwrap_or(&[]), text.as_bytes())?.to_vec();
        return Ok(Ok(format_handle_json(
            None,
            "carry",
            insert_carry(CarryState::Payload(next)),
        )?));
    }
    let digest = match prev {
        None => sha256_bytes(text.as_bytes()),
        Some(state) => sha256_stream_finalize(&state, text.as_bytes())?,
    };
    let id = insert_summary(DetachedSummary::PayloadHash(encode_lower_hex(&digest)));
    Ok(Ok(format_handle_json(None, "summary", id)?))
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
/// [`CoreError::InvalidArgument`] for malformed step requests, invalid or
/// replayed handles, or out-of-order collection runs.
pub fn step_principal_policy(input: JsValue<'_>) -> Result<KeyingResult<String>, CoreError> {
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
        "projection_diff" => step_diff(false, record),
        "grants_diff" => step_diff(true, record),
        "signer_keys" => step_signer_keys(record),
        "payload" => step_payload(record),
        "external_authority" => step_external_authority(record),
        _ => Err(bad_step("unknown principal policy step kind")),
    }
}
