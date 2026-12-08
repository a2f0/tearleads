//! Base-62 fractional order keys and to-do recurrence arithmetic
//! (`todoOrder.ts`, `todoRecurrence.ts`).

use crate::ViewModelError;
use crate::documents::calendar::CalendarRepeat;
use crate::documents::iso_date::{
    add_days_iso, add_months_anchored_iso, is_valid_iso_calendar_date, weekday_utc,
};

const DIGITS: &[u8; 62] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const MAX_CATCH_UP_STEPS: usize = 5_000;

/// Returns `true` when `key` is a non-empty base-62 fractional key not ending
/// in `'0'`.
#[must_use]
pub fn is_valid_order_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    let Some(&last) = bytes.last() else {
        return false;
    };
    if last == b'0' || !last.is_ascii_alphanumeric() {
        return false;
    }
    bytes.iter().all(u8::is_ascii_alphanumeric)
}

fn normalize_order_key(key: &str) -> &str {
    if is_valid_order_key(key) { key } else { "" }
}

fn digit_value(byte: Option<u8>, fallback: usize) -> usize {
    let Some(ch) = byte else {
        return fallback;
    };
    match ch {
        b'0'..=b'9' => usize::from(ch - b'0'),
        b'A'..=b'Z' => 10 + usize::from(ch - b'A'),
        b'a'..=b'z' => 36 + usize::from(ch - b'a'),
        _ => fallback,
    }
}

fn digit_char(index: usize) -> char {
    char::from(*DIGITS.get(index).unwrap_or(&b'0'))
}

fn midpoint(lower: &str, upper: Option<&str>) -> String {
    let low_bytes = lower.as_bytes();
    if let Some(high) = upper {
        let high_bytes = high.as_bytes();
        let mut shared = 0;
        while shared < high_bytes.len()
            && *low_bytes.get(shared).unwrap_or(&b'0') == *high_bytes.get(shared).unwrap_or(&0)
        {
            shared += 1;
        }
        if shared > 0 {
            let prefix = high.get(..shared).unwrap_or("");
            let next_low = lower.get(shared..).unwrap_or("");
            let next_high = high.get(shared..).unwrap_or("");
            let mut out = String::from(prefix);
            out.push_str(&midpoint(next_low, Some(next_high)));
            return out;
        }
    }

    let low_digit = digit_value(low_bytes.first().copied(), 0);
    let high_digit = match upper {
        None => DIGITS.len(),
        Some(high) => digit_value(high.as_bytes().first().copied(), 0),
    };
    if high_digit.saturating_sub(low_digit) > 1 {
        // Match JS `Math.round((lowDigit + highDigit) / 2)` (half rounds up).
        let mid = (low_digit + high_digit).div_ceil(2);
        return digit_char(mid).to_string();
    }
    if let Some(high) = upper
        && high.len() > 1
    {
        return high.get(..1).unwrap_or("").to_owned();
    }
    let mut out = String::new();
    out.push(digit_char(low_digit));
    out.push_str(&midpoint(lower.get(1..).unwrap_or(""), None));
    out
}

fn key_after(lower: &str) -> String {
    for (index, &byte) in lower.as_bytes().iter().enumerate() {
        let digit = digit_value(Some(byte), 0);
        if digit + 1 < DIGITS.len() {
            let mut out = String::from(lower.get(..index).unwrap_or(""));
            out.push(digit_char(digit + 1));
            return out;
        }
    }
    midpoint(lower, None)
}

/// Computes a fractional base-62 key strictly between `lower` and `upper`.
///
/// # Errors
/// Returns [`ViewModelError::InvalidArgument`] when bounds are not strictly
/// increasing.
pub fn order_key_between(
    lower: Option<&str>,
    upper: Option<&str>,
) -> Result<String, ViewModelError> {
    let low = lower.map_or("", normalize_order_key);
    let high = upper.map(normalize_order_key);
    if let Some(h) = high
        && (h.is_empty() || low >= h)
    {
        return Err(ViewModelError::InvalidArgument(
            "Order keys must be strictly increasing.".to_owned(),
        ));
    }
    if high.is_none() && !low.is_empty() {
        Ok(key_after(low))
    } else {
        Ok(midpoint(low, high))
    }
}

/// Sibling entry for [`plan_order_placement`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderedSibling {
    /// Row identifier.
    pub id: String,
    /// Current fractional order key.
    pub order: String,
}

/// Plans minimal `(id, order)` writes placing `moving_id` at `index` among
/// `siblings`, rekeying any tied run after the insertion point.
///
/// # Errors
/// Returns [`ViewModelError::InvalidArgument`] if key generation violates
/// strict ordering (unreachable for normalized sibling lists).
pub fn plan_order_placement(
    siblings: &[OrderedSibling],
    index: f64,
    moving_id: &str,
) -> Result<Vec<OrderedSibling>, ViewModelError> {
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let clamped = if !index.is_finite() || index <= 0.0 {
        0
    } else {
        let as_usize = index as usize;
        as_usize.min(siblings.len())
    };
    let lower = clamped
        .checked_sub(1)
        .and_then(|prev| siblings.get(prev))
        .map(|sibling| normalize_order_key(&sibling.order));

    let mut end = clamped;
    while let Some(sibling) = siblings.get(end) {
        let key = normalize_order_key(&sibling.order);
        let strictly_greater = match lower {
            None => !key.is_empty(),
            Some(low) => key > low,
        };
        if strictly_greater {
            break;
        }
        end += 1;
    }
    let upper = siblings
        .get(end)
        .map(|sibling| normalize_order_key(&sibling.order));

    let mut writes = Vec::with_capacity(end.saturating_sub(clamped) + 1);
    let mut previous = lower.map(str::to_owned);

    let first_order = order_key_between(previous.as_deref(), upper)?;
    writes.push(OrderedSibling {
        id: moving_id.to_owned(),
        order: first_order.clone(),
    });
    previous = Some(first_order);

    for sibling in siblings.get(clamped..end).unwrap_or(&[]) {
        let order = order_key_between(previous.as_deref(), upper)?;
        writes.push(OrderedSibling {
            id: sibling.id.clone(),
            order: order.clone(),
        });
        previous = Some(order);
    }
    Ok(writes)
}

/// Due-date status bucket for a to-do item (`todoRecurrence.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TodoDueStatus {
    /// No valid due date.
    None,
    /// Due date strictly before today.
    Overdue,
    /// Due today.
    Today,
    /// Due strictly after today.
    Upcoming,
}

/// Classifies `due_date` relative to `today`.
#[must_use]
pub fn todo_due_status(due_date: &str, today: &str) -> TodoDueStatus {
    if !is_valid_iso_calendar_date(due_date) {
        return TodoDueStatus::None;
    }
    match due_date.cmp(today) {
        std::cmp::Ordering::Less => TodoDueStatus::Overdue,
        std::cmp::Ordering::Equal => TodoDueStatus::Today,
        std::cmp::Ordering::Greater => TodoDueStatus::Upcoming,
    }
}

fn advance_todo_date(date_only: &str, repeat: CalendarRepeat) -> String {
    match repeat {
        CalendarRepeat::Daily => add_days_iso(date_only, 1),
        CalendarRepeat::Weekdays => {
            let mut next = add_days_iso(date_only, 1);
            while is_valid_iso_calendar_date(&next) && matches!(weekday_utc(&next), 0 | 6) {
                next = add_days_iso(&next, 1);
            }
            next
        }
        CalendarRepeat::Weekly => add_days_iso(date_only, 7),
        CalendarRepeat::Monthly => add_months_anchored_iso(date_only, 1),
        CalendarRepeat::Yearly => add_months_anchored_iso(date_only, 12),
    }
}

/// Computes the next recurring due date strictly after `today` while preserving
/// the schedule anchor (bounded by `MAX_CATCH_UP_STEPS = 5000`).
#[must_use]
pub fn next_todo_occurrence(due_date: &str, repeat: CalendarRepeat, today: &str) -> String {
    let start = if is_valid_iso_calendar_date(due_date) {
        due_date
    } else {
        today
    };
    let mut next = advance_todo_date(start, repeat);
    for _ in 0..MAX_CATCH_UP_STEPS {
        if !is_valid_iso_calendar_date(&next) {
            return next;
        }
        if next.as_str() > today {
            return next;
        }
        next = advance_todo_date(&next, repeat);
    }
    if next.as_str() > today {
        next
    } else {
        advance_todo_date(today, repeat)
    }
}
