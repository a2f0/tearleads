//! What base64 text spells, as the container KEK artifacts are held to it.
//!
//! `@tearleads/crypto` reads a keyring's and a bridge's base64 with the
//! platform's `atob`, which decodes more spellings than the canonical one,
//! and then holds the text to be the canonical spelling of what it decoded.
//! So it tells text that is no base64 from base64 that is not canonical, and
//! where it only measures a text it accepts every spelling `atob` decodes.
//! [`SealedMeasure`] says both of a text, and says them of a text that
//! crosses in parts: a keyring sealed at the last key epoch spells 4 MiB,
//! more than a keying request carries.

use crate::keying::base64::decode_canonical_base64;
use crate::keying::{JsString, JsValue};

/// What the parts of a base64 text read so far come to. The default is the
/// measure of no text.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SealedMeasure {
    /// Whether a character was read that base64 has no place for: one
    /// outside its alphabet, or one after padding.
    pub invalid: bool,
    /// Whether a part was read that is not canonical base64: the text is
    /// then not canonical base64.
    pub loose: bool,
    /// How many characters were read that are not whitespace.
    pub characters: u32,
    /// How many of them are padding.
    pub padding: u32,
}

impl SealedMeasure {
    /// The measure after `part`, the text that follows what was measured.
    /// A canonical text read in parts cut at multiples of four characters
    /// stays canonical; cut anywhere else it reads as not canonical.
    #[must_use]
    pub fn then(mut self, part: &str) -> Self {
        // A part after a padded one is no base64 at all, unless it is only
        // whitespace, which no canonical part is.
        if !part.is_empty() && decode_canonical_base64(part).is_none() {
            self.loose = true;
        }
        for byte in part.bytes() {
            match byte {
                // The whitespace `atob` removes before it decodes.
                b'\t' | b'\n' | 0x0c | b'\r' | b' ' => {}
                b'=' => {
                    self.padding = self.padding.saturating_add(1);
                    self.characters = self.characters.saturating_add(1);
                }
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' if self.padding == 0 => {
                    self.characters = self.characters.saturating_add(1);
                }
                _ => self.invalid = true,
            }
        }
        self
    }

    /// The measure of the whole text `text` holds. A string with a lone
    /// surrogate is no base64.
    #[must_use]
    pub fn of(text: JsString<'_>) -> Self {
        text.well_formed().map_or(
            Self {
                invalid: true,
                loose: true,
                ..Self::default()
            },
            |text| Self::default().then(text),
        )
    }

    /// How many bytes `atob` decodes the text to, or `None` for text it
    /// does not decode: padding is one or two characters that end a text of
    /// whole groups of four, and no text is one character past such a group.
    #[must_use]
    pub fn decoded_bytes(self) -> Option<u32> {
        let padded = self.padding > 0;
        if self.invalid || self.padding > 2 || (padded && !self.characters.is_multiple_of(4)) {
            return None;
        }
        let data = self.characters.checked_sub(self.padding)?;
        if data % 4 == 1 {
            return None;
        }
        // Four characters spell three bytes, and a last group of two or
        // three spells one or two.
        Some(data / 4 * 3 + (data % 4).saturating_sub(1))
    }

    /// How many bytes the text spells, if it is canonical base64.
    #[must_use]
    pub fn canonical_bytes(self) -> Option<u32> {
        self.decoded_bytes().filter(|_| !self.loose)
    }
}

/// How a keyring's `sealed` text reached the core.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SealedText {
    /// In the keyring, as its `sealed` property.
    Whole,
    /// In parts: the keyring holds a stand-in, and this is what the parts
    /// came to.
    InParts(SealedMeasure),
}

impl SealedText {
    /// The measure of the sealed text, which `sealed` holds if it crossed
    /// whole. A value that is no string has no measure.
    pub(super) fn measure(self, sealed: JsValue<'_>) -> Option<SealedMeasure> {
        match self {
            Self::Whole => sealed.as_string().map(SealedMeasure::of),
            Self::InParts(measure) => Some(measure),
        }
    }
}
