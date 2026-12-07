//! Canonical string order.

use core::cmp::Ordering;

/// Where `character` sorts among UTF-16 sequences that differ first at it.
///
/// A supplementary character is a surrogate pair in UTF-16, so its first code
/// unit lies in `D800..=DBFF`: above every basic-plane character below `D800`
/// and below every one from `E000` up. Scalar values never fall in the
/// surrogate range, so the three bands below do not overlap.
fn utf16_rank(character: char) -> u32 {
    let scalar = u32::from(character);
    match scalar {
        0..0xD800 => scalar,
        0xD800..0x1_0000 => scalar + 0x10_0000,
        _ => scalar - 0x1_0000 + 0xD800,
    }
}

/// Orders two strings by UTF-16 code unit, the order of the ECMAScript `<`
/// operator on strings.
///
/// Every canonical form sorts with this order: object keys in canonical JSON,
/// and every set a hash or signature covers. It is not the order of `str`,
/// which compares UTF-8 bytes and so places supplementary characters above
/// `U+E000..=U+FFFF`, where UTF-16 places them below.
#[must_use]
pub fn compare_canonical_strings(left: &str, right: &str) -> Ordering {
    let mut right_characters = right.chars();
    for left_character in left.chars() {
        match right_characters.next() {
            None => return Ordering::Greater,
            Some(right_character) if right_character == left_character => {}
            Some(right_character) => {
                return utf16_rank(left_character).cmp(&utf16_rank(right_character));
            }
        }
    }
    if right_characters.next().is_some() {
        Ordering::Less
    } else {
        Ordering::Equal
    }
}
