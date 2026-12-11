//! KDBX XML -> [`KeepassDatabase`] parser with document-order inner-stream
//! protection decryption and recycle-bin filtering.

use std::collections::BTreeMap;
use std::io::{self, Read};

use flate2::read::GzDecoder;
use subtle::ConstantTimeEq;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use zeroize::Zeroizing;

use crate::keepass::kdbx_format::DecryptedKdbx;
use crate::keepass::kdbx_time::parse_kdbx_timestamp;
use crate::keepass::streams::{InnerStreamCipher, MAX_KDBX_STREAM_BYTES};
use crate::keepass::xml::{XmlElement, parse_xml};
use crate::keepass::{
    KeepassAttachment, KeepassCustomField, KeepassDatabase, KeepassEntry, KeepassError,
    KeepassErrorKind, KeepassGroup, KeepassSkipped,
};

const EMPTY_UUID_B64: &str = "AAAAAAAAAAAAAAAAAAAAAA==";

/// Parses decrypted KDBX 3.1/4 XML into a [`KeepassDatabase`], advancing the
/// inner protected stream strictly in XML document order (including inside
/// `<History>` and recycled groups so subsequent entries never desync).
pub(crate) fn parse_kdbx_xml(
    mut decrypted: DecryptedKdbx,
) -> Result<KeepassDatabase, KeepassError> {
    let mut doc = parse_xml(&decrypted.xml)?;
    if doc.name != "KeePassFile" {
        return Err(KeepassError::new(
            KeepassErrorKind::Corrupt,
            "The database could not be read: XML root is not <KeePassFile>.",
        ));
    }

    decrypt_protected_elements_in_order(&mut doc, None, &mut decrypted.inner_stream)?;

    let meta = doc.child("Meta");
    if decrypted.major_version == 3
        && let Some(header_hash_b64) = meta.and_then(|m| m.child_text("HeaderHash"))
    {
        let trimmed = header_hash_b64.trim();
        if !trimmed.is_empty() {
            let decoded = decode_canonical_base64(trimmed).ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: invalid KDBX 3 HeaderHash.",
                )
            })?;
            if !bool::from(decoded.as_slice().ct_eq(&decrypted.header_sha256)) {
                return Err(KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: KDBX 3 HeaderHash mismatch.",
                ));
            }
        }
    }

    let db_name = meta
        .and_then(|m| m.child_text("DatabaseName"))
        .unwrap_or("")
        .to_owned();
    let recycle_bin_enabled = meta
        .and_then(|m| m.child_text("RecycleBinEnabled"))
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
    let recycle_bin_uuid = if recycle_bin_enabled {
        meta.and_then(|m| m.child_text("RecycleBinUUID"))
            .map(str::trim)
            .filter(|id| !id.is_empty() && *id != EMPTY_UUID_B64)
            .map(str::to_owned)
    } else {
        None
    };

    let mut attachment_budget = u64::try_from(MAX_KDBX_STREAM_BYTES).unwrap_or(u64::MAX);
    let binary_lengths = collect_binary_lengths(
        meta,
        &decrypted.inner_binary_lengths,
        &mut attachment_budget,
    );
    let root_group_el = doc
        .child("Root")
        .and_then(|r| r.child("Group"))
        .ok_or_else(|| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: XML missing <Root><Group>.",
            )
        })?;

    let mut skipped = KeepassSkipped::default();
    let root = read_group_el(
        root_group_el,
        recycle_bin_uuid.as_deref(),
        &binary_lengths,
        decrypted.major_version,
        &mut attachment_budget,
        &mut skipped,
    );
    Ok(KeepassDatabase {
        name: db_name,
        root,
        skipped,
    })
}

fn decrypt_protected_elements_in_order(
    el: &mut XmlElement,
    parent_name: Option<&str>,
    stream: &mut InnerStreamCipher,
) -> Result<(), KeepassError> {
    if el
        .attr("Protected")
        .is_some_and(|v| v.eq_ignore_ascii_case("true"))
        && !el.text.is_empty()
    {
        let compact: String = el.text.chars().filter(|c| !c.is_whitespace()).collect();
        let mut bytes = Zeroizing::new(decode_canonical_base64(&compact).ok_or_else(|| {
            KeepassError::new(
                KeepassErrorKind::Corrupt,
                "The database could not be read: invalid base64 in Protected value.",
            )
        })?);
        stream.apply_keystream(&mut bytes);
        if el.name == "Binary" || parent_name == Some("Binary") {
            // Protected <Meta><Binaries><Binary Protected="True"> and inline
            // <Binary><Value Protected="True"> in KDBX 3.1 files can hold
            // arbitrary non-UTF-8 attachment bytes; advance the stream and keep
            // the decrypted bytes base64-encoded for byte-length measurement.
            el.text = encode_canonical_base64(&bytes);
        } else {
            el.text = String::from_utf8(std::mem::take(&mut *bytes)).map_err(|_| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    "The database could not be read: decrypted Protected value is not valid UTF-8.",
                )
            })?;
        }
    }
    let name = el.name.clone();
    for child in &mut el.children {
        decrypt_protected_elements_in_order(child, Some(&name), stream)?;
    }
    Ok(())
}

fn collect_binary_lengths(
    meta: Option<&XmlElement>,
    inner_bins: &[usize],
    attachment_budget: &mut u64,
) -> BTreeMap<String, usize> {
    let mut lengths = BTreeMap::new();
    for (idx, &len) in inner_bins.iter().enumerate() {
        let _ = lengths.insert(idx.to_string(), len);
    }
    if let Some(bins) = meta.and_then(|m| m.child("Binaries")) {
        for bin in bins.children_named("Binary") {
            let Some(id) = bin.attr("ID") else {
                continue;
            };
            let compact: String = bin.text.chars().filter(|c| !c.is_whitespace()).collect();
            let raw = decode_canonical_base64(&compact).unwrap_or_default();
            let compressed = bin
                .attr("Compressed")
                .is_some_and(|v| v.eq_ignore_ascii_case("true"));
            let byte_len = if compressed {
                uncompressed_len_bounded(&raw, attachment_budget)
            } else {
                raw.len()
            };
            let _ = lengths.insert(id.to_owned(), byte_len);
        }
    }
    lengths
}

fn uncompressed_len_bounded(raw: &[u8], remaining_budget: &mut u64) -> usize {
    if *remaining_budget == 0 {
        return 0;
    }
    let mut limited = GzDecoder::new(raw).take(*remaining_budget);
    let counted = io::copy(&mut limited, &mut io::sink()).unwrap_or(0);
    *remaining_budget = remaining_budget.saturating_sub(counted);
    usize::try_from(counted).unwrap_or(usize::MAX)
}

fn count_recycled_group(group: &XmlElement, skipped: &mut KeepassSkipped) {
    skipped.recycled_groups = skipped.recycled_groups.saturating_add(1);
    skipped.recycled_entries = skipped
        .recycled_entries
        .saturating_add(group.children_named("Entry").count());
    for child in group.children_named("Group") {
        count_recycled_group(child, skipped);
    }
}

fn read_group_el(
    group: &XmlElement,
    recycle_bin_uuid: Option<&str>,
    binary_lengths: &BTreeMap<String, usize>,
    major_version: u16,
    attachment_budget: &mut u64,
    skipped: &mut KeepassSkipped,
) -> KeepassGroup {
    let id = group.child_text("UUID").unwrap_or("").trim().to_owned();
    let name = group.child_text("Name").unwrap_or("").to_owned();
    let mut groups = Vec::new();
    for child in group.children_named("Group") {
        let child_id = child.child_text("UUID").unwrap_or("").trim();
        if recycle_bin_uuid.is_some_and(|rb| rb == child_id) {
            count_recycled_group(child, skipped);
            continue;
        }
        groups.push(read_group_el(
            child,
            recycle_bin_uuid,
            binary_lengths,
            major_version,
            attachment_budget,
            skipped,
        ));
    }
    let entries = group
        .children_named("Entry")
        .map(|entry| read_entry_el(entry, binary_lengths, major_version, attachment_budget))
        .collect();
    KeepassGroup {
        id,
        name,
        groups,
        entries,
    }
}

fn read_entry_el(
    entry: &XmlElement,
    binary_lengths: &BTreeMap<String, usize>,
    major_version: u16,
    attachment_budget: &mut u64,
) -> KeepassEntry {
    let id = entry.child_text("UUID").unwrap_or("").trim().to_owned();
    let mut title = String::new();
    let mut username = String::new();
    let mut password = String::new();
    let mut url = String::new();
    let mut notes = String::new();
    let mut custom_fields = Vec::new();

    for string_el in entry.children_named("String") {
        let key = string_el.child_text("Key").unwrap_or("");
        let val_el = string_el.child("Value");
        let value = val_el.map_or("", |v| v.text.as_str());
        let protected = val_el.is_some_and(|v| {
            v.attr("Protected")
                .is_some_and(|p| p.eq_ignore_ascii_case("true"))
        });
        match key {
            "Title" => value.clone_into(&mut title),
            "UserName" => value.clone_into(&mut username),
            "Password" => value.clone_into(&mut password),
            "URL" => value.clone_into(&mut url),
            "Notes" => value.clone_into(&mut notes),
            other => custom_fields.push(KeepassCustomField {
                name: other.to_owned(),
                value: value.to_owned(),
                protected,
            }),
        }
    }

    let tags = entry
        .child_text("Tags")
        .unwrap_or("")
        .split([',', ';'])
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect();

    let times = entry.child("Times");
    let created_at = times
        .and_then(|t| t.child_text("CreationTime"))
        .and_then(|raw| parse_kdbx_timestamp(raw, major_version));
    let modified_at = times
        .and_then(|t| t.child_text("LastModificationTime"))
        .and_then(|raw| parse_kdbx_timestamp(raw, major_version));
    let expires = times
        .and_then(|t| t.child_text("Expires"))
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("true"));
    let expires_at = if expires {
        times
            .and_then(|t| t.child_text("ExpiryTime"))
            .and_then(|raw| parse_kdbx_timestamp(raw, major_version))
    } else {
        None
    };

    let attachments = entry
        .children_named("Binary")
        .filter_map(|bin| {
            let name = bin.child_text("Key")?.to_owned();
            let val_el = bin.child("Value")?;
            let byte_length = if let Some(r) = val_el.attr("Ref") {
                binary_lengths.get(r).copied().unwrap_or(0)
            } else {
                let compact: String = val_el.text.chars().filter(|c| !c.is_whitespace()).collect();
                let raw = decode_canonical_base64(&compact).unwrap_or_default();
                if val_el
                    .attr("Compressed")
                    .is_some_and(|c| c.eq_ignore_ascii_case("true"))
                {
                    uncompressed_len_bounded(&raw, attachment_budget)
                } else {
                    raw.len()
                }
            };
            Some(KeepassAttachment { name, byte_length })
        })
        .collect();

    let history_count = entry
        .child("History")
        .map_or(0, |h| h.children_named("Entry").count());

    KeepassEntry {
        id,
        title,
        username,
        password,
        url,
        notes,
        tags,
        expires_at,
        created_at,
        modified_at,
        custom_fields,
        attachments,
        history_count,
    }
}
