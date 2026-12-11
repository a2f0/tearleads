//! KDBX 4 XML serializer from [`KeepassOutputGroup`], encrypting `Password`
//! and protected custom fields in XML document order via [`InnerStreamCipher`].

use std::collections::BTreeSet;
use std::fmt::Write as _;

use tearleads_client::ports::RngPort;
use tearleads_core::keying::base64::encode_canonical_base64;
use zeroize::Zeroizing;

use crate::keepass::kdbx_time::{
    encode_kdbx4_timestamp, is_valid_non_empty_keepass_uuid, parse_iso_to_unix_secs,
};
use crate::keepass::streams::InnerStreamCipher;
use crate::keepass::xml::escape_xml;
use crate::keepass::{KeepassError, KeepassErrorKind, KeepassOutputEntry, KeepassOutputGroup};

const EMPTY_UUID_B64: &str = "AAAAAAAAAAAAAAAAAAAAAA==";
const UNNAMED_FIELD: &str = "Untitled attribute";
const STANDARD_FIELDS: [&str; 5] = ["Title", "UserName", "Password", "URL", "Notes"];

/// Builds a KDBX 4 UTF-8 XML document from `root`, encrypting `Password` and
/// protected custom fields in document order using `inner_stream`.
pub(crate) fn build_kdbx4_xml<R: RngPort + ?Sized>(
    root: &KeepassOutputGroup,
    db_name: &str,
    now_iso: &str,
    inner_stream: &mut InnerStreamCipher,
    rng: &mut R,
) -> Result<String, KeepassError> {
    let now_secs = parse_iso_to_unix_secs(now_iso).ok_or_else(|| {
        KeepassError::new(
            KeepassErrorKind::Corrupt,
            format!("invalid write timestamp '{now_iso}'"),
        )
    })?;
    let now_b64 = encode_kdbx4_timestamp(now_secs);
    let mut used_uuids = BTreeSet::new();
    let root_uuid = choose_uuid(root.id.as_deref(), &mut used_uuids, rng)?;

    let mut xml = String::with_capacity(4096);
    xml.push_str("<?xml version=\"1.0\" encoding=\"utf-8\" standalone=\"yes\"?>\n");
    xml.push_str("<KeePassFile>\n<Meta>\n");
    xml.push_str("<Generator>Tearleads</Generator>\n");
    let _ = writeln!(xml, "<DatabaseName>{}</DatabaseName>", escape_xml(db_name));
    let _ = writeln!(xml, "<DatabaseNameChanged>{now_b64}</DatabaseNameChanged>");
    xml.push_str("<MemoryProtection>");
    xml.push_str("<ProtectTitle>False</ProtectTitle>");
    xml.push_str("<ProtectUserName>False</ProtectUserName>");
    xml.push_str("<ProtectPassword>True</ProtectPassword>");
    xml.push_str("<ProtectURL>False</ProtectURL>");
    xml.push_str("<ProtectNotes>False</ProtectNotes>");
    xml.push_str("</MemoryProtection>\n");
    xml.push_str("<RecycleBinEnabled>True</RecycleBinEnabled>\n");
    let _ = writeln!(xml, "<RecycleBinUUID>{EMPTY_UUID_B64}</RecycleBinUUID>");
    let _ = writeln!(xml, "<RecycleBinChanged>{now_b64}</RecycleBinChanged>");
    let _ = writeln!(xml, "<LastSelectedGroup>{root_uuid}</LastSelectedGroup>");
    let _ = writeln!(
        xml,
        "<LastTopVisibleGroup>{root_uuid}</LastTopVisibleGroup>"
    );
    xml.push_str("</Meta>\n<Root>\n");
    write_group_xml(
        &mut xml,
        root,
        &root_uuid,
        &now_b64,
        &mut used_uuids,
        inner_stream,
        rng,
    )?;
    xml.push_str("</Root>\n</KeePassFile>\n");
    Ok(xml)
}

fn write_group_xml<R: RngPort + ?Sized>(
    xml: &mut String,
    group: &KeepassOutputGroup,
    group_uuid: &str,
    now_b64: &str,
    used_uuids: &mut BTreeSet<String>,
    inner_stream: &mut InnerStreamCipher,
    rng: &mut R,
) -> Result<(), KeepassError> {
    xml.push_str("<Group>\n");
    let _ = writeln!(xml, "<UUID>{group_uuid}</UUID>");
    let _ = writeln!(xml, "<Name>{}</Name>", escape_xml(&group.name));
    let _ = writeln!(
        xml,
        "<Times><CreationTime>{now_b64}</CreationTime><LastModificationTime>{now_b64}</LastModificationTime><LastAccessTime>{now_b64}</LastAccessTime><ExpiryTime>{now_b64}</ExpiryTime><Expires>False</Expires><UsageCount>0</UsageCount><LocationChanged>{now_b64}</LocationChanged></Times>"
    );
    for entry in &group.entries {
        write_entry_xml(xml, entry, now_b64, used_uuids, inner_stream, rng)?;
    }
    for child in &group.groups {
        let child_uuid = choose_uuid(child.id.as_deref(), used_uuids, rng)?;
        write_group_xml(
            xml,
            child,
            &child_uuid,
            now_b64,
            used_uuids,
            inner_stream,
            rng,
        )?;
    }
    xml.push_str("</Group>\n");
    Ok(())
}

fn write_entry_xml<R: RngPort + ?Sized>(
    xml: &mut String,
    entry: &KeepassOutputEntry,
    now_b64: &str,
    used_uuids: &mut BTreeSet<String>,
    inner_stream: &mut InnerStreamCipher,
    rng: &mut R,
) -> Result<(), KeepassError> {
    let entry_uuid = choose_uuid(entry.id.as_deref(), used_uuids, rng)?;
    let created_b64 = entry
        .created_at
        .as_deref()
        .and_then(parse_iso_to_unix_secs)
        .map_or_else(|| now_b64.to_owned(), encode_kdbx4_timestamp);
    let (expires_flag, expiry_b64) = match entry.expires_at.as_deref() {
        None => ("False", now_b64.to_owned()),
        Some(raw) => {
            let secs = parse_iso_to_unix_secs(raw).ok_or_else(|| {
                KeepassError::new(
                    KeepassErrorKind::Corrupt,
                    format!(
                        "The entry \"{}\" expires at \"{raw}\", which is not a time.",
                        entry.title
                    ),
                )
            })?;
            ("True", encode_kdbx4_timestamp(secs))
        }
    };

    xml.push_str("<Entry>\n");
    let _ = writeln!(xml, "<UUID>{entry_uuid}</UUID>");
    let _ = writeln!(
        xml,
        "<Times><CreationTime>{created_b64}</CreationTime><LastModificationTime>{now_b64}</LastModificationTime><LastAccessTime>{now_b64}</LastAccessTime><ExpiryTime>{expiry_b64}</ExpiryTime><Expires>{expires_flag}</Expires><UsageCount>0</UsageCount><LocationChanged>{created_b64}</LocationChanged></Times>"
    );
    write_plain_string(xml, "Title", &entry.title);
    write_plain_string(xml, "UserName", &entry.username);
    write_protected_string(xml, "Password", &entry.password, inner_stream);
    write_plain_string(xml, "URL", &entry.url);
    write_plain_string(xml, "Notes", &entry.notes);

    let mut taken: BTreeSet<String> = STANDARD_FIELDS.iter().map(|s| (*s).to_owned()).collect();
    for field in &entry.custom_fields {
        let name = unique_field_name(&field.name, &mut taken);
        if field.protected {
            write_protected_string(xml, &name, &field.value, inner_stream);
        } else {
            write_plain_string(xml, &name, &field.value);
        }
    }
    let tags_joined = entry.tags.join(",");
    let _ = writeln!(xml, "<Tags>{}</Tags>", escape_xml(&tags_joined));
    xml.push_str("</Entry>\n");
    Ok(())
}

fn write_plain_string(xml: &mut String, key: &str, value: &str) {
    let _ = writeln!(
        xml,
        "<String><Key>{}</Key><Value>{}</Value></String>",
        escape_xml(key),
        escape_xml(value)
    );
}

fn write_protected_string(
    xml: &mut String,
    key: &str,
    value: &str,
    inner_stream: &mut InnerStreamCipher,
) {
    let mut bytes = Zeroizing::new(value.as_bytes().to_vec());
    inner_stream.apply_keystream(&mut bytes);
    let encoded = encode_canonical_base64(&bytes);
    let _ = writeln!(
        xml,
        "<String><Key>{}</Key><Value Protected=\"True\">{encoded}</Value></String>",
        escape_xml(key)
    );
}

fn unique_field_name(raw: &str, taken: &mut BTreeSet<String>) -> String {
    let base = if raw.trim().is_empty() {
        UNNAMED_FIELD
    } else {
        raw
    };
    let mut candidate = base.to_owned();
    let mut copy = 2_usize;
    while taken.contains(&candidate) {
        candidate = format!("{base} ({copy})");
        copy += 1;
    }
    let _ = taken.insert(candidate.clone());
    candidate
}

fn choose_uuid<R: RngPort + ?Sized>(
    requested: Option<&str>,
    used: &mut BTreeSet<String>,
    rng: &mut R,
) -> Result<String, KeepassError> {
    if let Some(id) = requested
        && !used.contains(id)
        && is_valid_non_empty_keepass_uuid(id)
    {
        let _ = used.insert(id.to_owned());
        return Ok(id.to_owned());
    }
    loop {
        let mut raw = [0_u8; 16];
        rng.fill_bytes(&mut raw)
            .map_err(|e| KeepassError::new(KeepassErrorKind::Corrupt, e.to_string()))?;
        if raw.iter().all(|&b| b == 0) {
            continue;
        }
        let b64 = encode_canonical_base64(&raw);
        if used.insert(b64.clone()) {
            return Ok(b64);
        }
    }
}
