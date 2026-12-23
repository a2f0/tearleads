//! Canonical decomposition (Unicode NFD) for search folding.
//!
//! The tables hold one step of each decomposition: its first part, which can
//! decompose further, and the mark after it. They follow Unicode 18.0, and the
//! tests hold this module to the `unicode-normalization` crate, whose tables
//! take 13 to 15 KB more of gzipped WebAssembly.
//!
//! Decompositions and combining classes of assigned code points never change,
//! so a later Unicode version can only add entries.

mod classes;
mod steps;
#[cfg(test)]
mod tests;

use std::sync::LazyLock;

use tearleads_core::canonical::sort_stable_by_key;

use classes::combining_class;
use steps::RUNS;

/// The first character that decomposes.
const FIRST_DECOMPOSED: char = '\u{c0}';
/// Fills the places that a decomposition leaves empty.
const EMPTY: char = '\0';

const HANGUL_SYLLABLES: core::ops::RangeInclusive<char> = '\u{ac00}'..='\u{d7a3}';
const HANGUL_VOWELS: u32 = 21;
/// The number of trailing consonants, counting "none".
const HANGUL_TRAILS: u32 = 28;

/// How many characters have a step in [`STEPS`].
const STEP_COUNT: usize = 2_081;

/// The first step of every decomposition but the Hangul ones, sorted: the
/// character, its first part, and the mark after it or [`EMPTY`].
static STEPS: LazyLock<Vec<(char, char, char)>> = LazyLock::new(|| {
    let mut steps = Vec::with_capacity(STEP_COUNT);
    for &(start, run) in RUNS {
        let (firsts, marks) = run.split_once('|').unwrap_or((run, ""));
        let marks = marks.chars().chain(core::iter::repeat(EMPTY));
        for ((ch, first), mark) in (start..).zip(firsts.chars()).zip(marks) {
            if first != ch {
                steps.push((ch, first, mark));
            }
        }
    }
    steps
});

/// The two or three letters of a Hangul syllable.
fn decompose_hangul(syllable: char) -> [char; 4] {
    let index = u32::from(syllable) - u32::from(*HANGUL_SYLLABLES.start());
    let (open_syllable, trail) = (index / HANGUL_TRAILS, index % HANGUL_TRAILS);
    let letter = |first: char, offset: u32| char::from_u32(u32::from(first) + offset);
    [
        letter('\u{1100}', open_syllable / HANGUL_VOWELS),
        letter('\u{1161}', open_syllable % HANGUL_VOWELS),
        letter('\u{11a7}', trail).filter(|_| trail != 0),
        None,
    ]
    .map(|letter| letter.unwrap_or(EMPTY))
}

/// The NFD form of `ch`, filled up with [`EMPTY`]. No form is longer.
fn decompose(ch: char) -> [char; 4] {
    if HANGUL_SYLLABLES.contains(&ch) {
        return decompose_hangul(ch);
    }
    let mut parts = [ch, EMPTY, EMPTY, EMPTY];
    while let Ok(step) = STEPS.binary_search_by_key(&parts[0], |step| step.0)
        && let Some(&(_, first, mark)) = STEPS.get(step)
    {
        if mark != EMPTY {
            parts.rotate_right(1);
            parts[1] = mark;
        }
        parts[0] = first;
    }
    parts
}

/// Calls `emit` with each character of the NFD form of `ch`.
pub(super) fn decompose_char(ch: char, mut emit: impl FnMut(char)) {
    if ch < FIRST_DECOMPOSED {
        emit(ch);
    } else {
        decompose(ch)
            .into_iter()
            .filter(|&part| part != EMPTY)
            .for_each(emit);
    }
}

/// Returns the characters of the NFD form of `text`.
pub(super) fn decompose_text(text: &str) -> Vec<char> {
    let mut parts = Vec::with_capacity(text.len());
    for ch in text.chars() {
        decompose_char(ch, |part| parts.push((combining_class(part), part)));
    }
    // Canonical ordering: a run of combining marks is sorted by class, and a
    // character of class zero ends the run.
    for marks in parts.chunk_by_mut(|left, right| left.0 != 0 && right.0 != 0) {
        sort_stable_by_key(marks, |part| part.0);
    }
    parts.into_iter().map(|part| part.1).collect()
}
