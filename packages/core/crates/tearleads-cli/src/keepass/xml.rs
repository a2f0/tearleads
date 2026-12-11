//! Bounded, zero-unsafe, panic-free XML parser and writer for `KeePass` KDBX
//! XML payloads and XML key files.

use crate::keepass::{KeepassError, KeepassErrorKind};

const MAX_XML_DEPTH: usize = 128;
const MAX_XML_NODES: usize = 500_000;

/// Minimal XML element DOM node preserving exact child element order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct XmlElement {
    /// Element tag name (e.g. `Entry`, `String`, `Value`).
    pub(crate) name: String,
    /// Element attributes as `(name, unescaped_value)`.
    pub(crate) attrs: Vec<(String, String)>,
    /// Concatenated text/CDATA directly inside this element.
    pub(crate) text: String,
    /// Direct child elements in document order.
    pub(crate) children: Vec<Self>,
}

impl XmlElement {
    /// Returns the first attribute matching `name` (case-sensitive).
    #[must_use]
    pub(crate) fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    /// Returns the first direct child element named `name`.
    #[must_use]
    pub(crate) fn child(&self, name: &str) -> Option<&Self> {
        self.children.iter().find(|c| c.name == name)
    }

    /// Returns the text of the first direct child named `name`.
    #[must_use]
    pub(crate) fn child_text(&self, name: &str) -> Option<&str> {
        self.child(name).map(|c| c.text.as_str())
    }

    /// Iterates over all direct child elements named `name`.
    pub(crate) fn children_named<'a>(
        &'a self,
        name: &'a str,
    ) -> impl Iterator<Item = &'a Self> + 'a {
        self.children.iter().filter(move |c| c.name == name)
    }
}

/// Parses UTF-8 XML bytes (stripping an optional UTF-8 BOM) into its root [`XmlElement`].
///
/// # Errors
/// Returns [`KeepassErrorKind::Corrupt`] on malformed, truncated, or deeply nested XML.
pub(crate) fn parse_xml(input: &str) -> Result<XmlElement, KeepassError> {
    let trimmed = input.strip_prefix('\u{FEFF}').unwrap_or(input);
    let mut parser = Parser {
        src: trimmed,
        pos: 0,
        nodes: 0,
    };
    parser.skip_prolog_and_misc()?;
    let root = parser.parse_element(0)?;
    parser.skip_prolog_and_misc()?;
    if !parser.is_eof() {
        return Err(corrupt("unexpected trailing content after XML root"));
    }
    Ok(root)
}

/// Escapes `text` for safe XML element text or attribute serialization,
/// stripping XML 1.0 illegal control characters (keeping `\t`, `\n`, `\r`).
#[must_use]
pub(crate) fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            c if is_valid_xml_char(c) => out.push(c),
            _ => {}
        }
    }
    out
}

const fn is_valid_xml_char(ch: char) -> bool {
    let cp = ch as u32;
    cp == 0x09
        || cp == 0x0A
        || cp == 0x0D
        || (cp >= 0x20 && cp <= 0xD7FF)
        || (cp >= 0xE000 && cp <= 0xFFFD)
        || (cp >= 0x1_0000 && cp <= 0x10_FFFF)
}

fn corrupt(detail: &str) -> KeepassError {
    KeepassError::new(
        KeepassErrorKind::Corrupt,
        format!("The database could not be read: invalid XML ({detail})."),
    )
}

struct Parser<'a> {
    src: &'a str,
    pos: usize,
    nodes: usize,
}

impl<'a> Parser<'a> {
    fn rest(&self) -> &'a str {
        self.src.get(self.pos..).unwrap_or("")
    }

    const fn is_eof(&self) -> bool {
        self.pos >= self.src.len()
    }

    fn starts_with(&self, needle: &str) -> bool {
        self.rest().starts_with(needle)
    }

    fn skip_ws(&mut self) {
        while let Some(ch) = self.rest().chars().next() {
            if matches!(ch, ' ' | '\t' | '\r' | '\n') {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn skip_prolog_and_misc(&mut self) -> Result<(), KeepassError> {
        loop {
            self.skip_ws();
            if self.starts_with("<!--") {
                self.skip_until("-->", "unterminated XML comment")?;
            } else if self.starts_with("<?") {
                self.skip_until("?>", "unterminated XML processing instruction")?;
            } else if self.starts_with("<!DOCTYPE") {
                self.skip_until(">", "unterminated XML DOCTYPE")?;
            } else {
                return Ok(());
            }
        }
    }

    fn skip_until(&mut self, end: &str, err_msg: &str) -> Result<(), KeepassError> {
        let Some(idx) = self.rest().find(end) else {
            return Err(corrupt(err_msg));
        };
        self.pos += idx + end.len();
        Ok(())
    }

    fn parse_element(&mut self, depth: usize) -> Result<XmlElement, KeepassError> {
        if depth > MAX_XML_DEPTH {
            return Err(corrupt("XML nesting depth limit exceeded"));
        }
        self.nodes = self.nodes.saturating_add(1);
        if self.nodes > MAX_XML_NODES {
            return Err(corrupt("XML node count limit exceeded"));
        }
        if !self.starts_with("<") || self.starts_with("</") || self.starts_with("<!") {
            return Err(corrupt("expected XML start tag"));
        }
        self.pos += 1;
        let name = self.parse_name()?;
        let attrs = self.parse_attributes()?;
        self.skip_ws();
        if self.starts_with("/>") {
            self.pos += 2;
            return Ok(XmlElement {
                name,
                attrs,
                text: String::new(),
                children: Vec::new(),
            });
        }
        if !self.starts_with(">") {
            return Err(corrupt("expected '>' to close start tag"));
        }
        self.pos += 1;

        let mut text = String::new();
        let mut children = Vec::new();
        loop {
            if self.is_eof() {
                return Err(corrupt("unexpected EOF inside XML element"));
            }
            if self.starts_with("</") {
                self.pos += 2;
                let close_name = self.parse_name()?;
                self.skip_ws();
                if !self.starts_with(">") {
                    return Err(corrupt("expected '>' on closing tag"));
                }
                self.pos += 1;
                if close_name != name {
                    return Err(corrupt("mismatched XML closing tag"));
                }
                return Ok(XmlElement {
                    name,
                    attrs,
                    text,
                    children,
                });
            }
            if self.starts_with("<!--") {
                self.skip_until("-->", "unterminated XML comment")?;
            } else if self.starts_with("<![CDATA[") {
                self.pos += "<![CDATA[".len();
                let Some(end_idx) = self.rest().find("]]>") else {
                    return Err(corrupt("unterminated CDATA section"));
                };
                if let Some(chunk) = self.rest().get(..end_idx) {
                    text.push_str(chunk);
                }
                self.pos += end_idx + 3;
            } else if self.starts_with("<?") {
                self.skip_until("?>", "unterminated processing instruction")?;
            } else if self.starts_with("<") {
                children.push(self.parse_element(depth + 1)?);
            } else {
                let end = self.rest().find('<').unwrap_or_else(|| self.rest().len());
                let raw = self.rest().get(..end).unwrap_or("");
                self.pos += end;
                unescape_into(raw, &mut text)?;
            }
        }
    }

    fn parse_name(&mut self) -> Result<String, KeepassError> {
        let rest = self.rest();
        let mut len = 0_usize;
        for ch in rest.chars() {
            if ch.is_alphanumeric() || matches!(ch, '_' | '-' | ':' | '.') {
                len += ch.len_utf8();
            } else {
                break;
            }
        }
        if len == 0 {
            return Err(corrupt("empty XML name"));
        }
        let name = rest.get(..len).unwrap_or("").to_owned();
        self.pos += len;
        Ok(name)
    }

    fn parse_attributes(&mut self) -> Result<Vec<(String, String)>, KeepassError> {
        let mut attrs = Vec::new();
        loop {
            self.skip_ws();
            if self.starts_with("/>") || self.starts_with(">") || self.is_eof() {
                return Ok(attrs);
            }
            let key = self.parse_name()?;
            self.skip_ws();
            if !self.starts_with("=") {
                return Err(corrupt("expected '=' after attribute name"));
            }
            self.pos += 1;
            self.skip_ws();
            let quote = match self.rest().as_bytes().first().copied() {
                Some(b'"') => '"',
                Some(b'\'') => '\'',
                _ => return Err(corrupt("expected quoted attribute value")),
            };
            self.pos += 1;
            let Some(end_idx) = self.rest().find(quote) else {
                return Err(corrupt("unterminated XML attribute value"));
            };
            let raw_val = self.rest().get(..end_idx).unwrap_or("");
            self.pos += end_idx + 1;
            let mut val = String::with_capacity(raw_val.len());
            unescape_into(raw_val, &mut val)?;
            attrs.push((key, val));
        }
    }
}

fn unescape_into(raw: &str, out: &mut String) -> Result<(), KeepassError> {
    let mut rest = raw;
    while let Some(amp_idx) = rest.find('&') {
        if let Some(prefix) = rest.get(..amp_idx) {
            out.push_str(prefix);
        }
        let after_amp = rest.get(amp_idx + 1..).unwrap_or("");
        let Some(semi_idx) = after_amp.find(';') else {
            return Err(corrupt("unterminated XML entity reference"));
        };
        let entity = after_amp.get(..semi_idx).unwrap_or("");
        let decoded = decode_entity(entity)?;
        out.push(decoded);
        rest = after_amp.get(semi_idx + 1..).unwrap_or("");
    }
    out.push_str(rest);
    Ok(())
}

fn decode_entity(entity: &str) -> Result<char, KeepassError> {
    match entity {
        "amp" => Ok('&'),
        "lt" => Ok('<'),
        "gt" => Ok('>'),
        "quot" => Ok('"'),
        "apos" => Ok('\''),
        _ => {
            let code = if let Some(hex) = entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
            {
                u32::from_str_radix(hex, 16).ok()
            } else if let Some(dec) = entity.strip_prefix('#') {
                dec.parse::<u32>().ok()
            } else {
                None
            };
            code.and_then(char::from_u32)
                .ok_or_else(|| corrupt("unknown or invalid XML character reference"))
        }
    }
}
