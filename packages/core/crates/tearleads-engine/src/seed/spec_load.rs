//! Continuity `seed.json` parsing and manifest-verified asset loading.

use tearleads_core::canonical::StringSet;

use super::SeedError;
use super::deterministic::{seed_digest_bytes, seed_digest_str};
use super::ordered_json::OrderedJson;
use super::spec::{
    LoadedContinuityAssets, SeedAssetSource, SeedContact, SeedFolder, SeedManifestEntry, SeedSpec,
};
use super::spec_decode::{decode_seed_spec, parse_manifest_entries};
use super::validate::{is_valid_asset_name, validate_seed_spec_json};

/// Parses and validates a Continuity schema-v10 `seed.json` UTF-8 string.
///
/// # Errors
/// Returns [`SeedError::InvalidSpec`] on malformed JSON or any schema/semantic violation.
pub fn parse_seed_spec_json(json_str: &str) -> Result<SeedSpec, SeedError> {
    let parsed = OrderedJson::parse(json_str)?;
    validate_seed_spec_json(&parsed)?;
    decode_seed_spec(&parsed)
}

fn collect_folder_attachment_names(folders: &[SeedFolder], push_name: &mut impl FnMut(&str)) {
    for folder in folders {
        for note in &folder.notes {
            for att in &note.attachments {
                push_name(&att.file);
            }
        }
        for folder_file in &folder.files {
            for att in &folder_file.file.attachments {
                push_name(&att.file);
            }
        }
        collect_folder_attachment_names(&folder.folders, push_name);
    }
}

fn collect_contact_attachment_names(contact: &SeedContact, push_name: &mut impl FnMut(&str)) {
    if let Some(ref avatar) = contact.avatar {
        push_name(&avatar.file);
    }
    for photo in &contact.photos {
        push_name(&photo.file);
    }
}

/// Loads and verifies `manifest.json`, `tearleads/seed.json`, referenced
/// attachment digests, and `tearleads/expectations.json` from `source`,
/// matching `loadContinuityAssetsFromReader` in `continuityAssets.ts`.
///
/// # Errors
/// Returns [`SeedError::Asset`] or [`SeedError::InvalidSpec`] if any manifest
/// entry is missing, duplicated, size-mismatched, hash-mismatched, or invalid.
pub fn load_continuity_assets<A: SeedAssetSource + ?Sized>(
    source: &mut A,
) -> Result<LoadedContinuityAssets, SeedError> {
    let manifest_bytes = source.read_path("manifest.json")?;
    let manifest_text = std::str::from_utf8(&manifest_bytes)
        .map_err(|err| SeedError::Asset(format!("Invalid UTF-8 in manifest.json: {err}")))?;
    let manifest_json = OrderedJson::parse(manifest_text)?;
    let manifest_entries = parse_manifest_entries(&manifest_json)?;

    let seed_bytes = verify_and_read_asset(source, &manifest_entries, "seed.json")?;
    let seed_text = std::str::from_utf8(&seed_bytes)
        .map_err(|err| SeedError::InvalidSpec(format!("Invalid UTF-8 in seed.json: {err}")))?;
    let spec = parse_seed_spec_json(seed_text)?;

    // Preserve exact TS insertion order & recursive scope for `datasetSha256` parity.
    let mut seen_names = StringSet::new();
    let mut ordered_names = Vec::new();
    let mut push_name = |name: &str| {
        if seen_names.insert(name.to_owned()) {
            ordered_names.push(name.to_owned());
        }
    };
    if let Some(ref owner) = spec.owner {
        collect_contact_attachment_names(owner, &mut push_name);
    }
    for contact in &spec.contacts {
        collect_contact_attachment_names(contact, &mut push_name);
    }
    for note in &spec.notes {
        for att in &note.attachments {
            push_name(&att.file);
        }
    }
    for file in &spec.files {
        for att in &file.attachments {
            push_name(&att.file);
        }
    }
    collect_folder_attachment_names(&spec.folders, &mut push_name);
    if let Some(ref trash) = spec.trash {
        for note in &trash.notes {
            for att in &note.attachments {
                push_name(&att.file);
            }
        }
        for file in &trash.files {
            for att in &file.attachments {
                push_name(&att.file);
            }
        }
    }
    for share in &spec.external_shares {
        for folder in &share.folders {
            for note in &folder.notes {
                for att in &note.attachments {
                    push_name(&att.file);
                }
            }
            for file in &folder.files {
                for att in &file.attachments {
                    push_name(&att.file);
                }
            }
        }
    }

    let seed_sha256 = seed_digest_bytes(&seed_bytes);
    let mut digests = Vec::with_capacity(1 + ordered_names.len());
    digests.push(OrderedJson::String(seed_sha256.clone()));
    for name in &ordered_names {
        let bytes = verify_and_read_asset(source, &manifest_entries, name)?;
        digests.push(OrderedJson::String(seed_digest_bytes(&bytes)));
    }
    let expectations_bytes = verify_and_read_asset(source, &manifest_entries, "expectations.json")?;

    Ok(LoadedContinuityAssets {
        spec,
        manifest_entries,
        seed_sha256,
        dataset_sha256: seed_digest_str(&OrderedJson::Array(digests).to_json_string()),
        expectations_sha256: seed_digest_bytes(&expectations_bytes),
    })
}

/// Reads and verifies `tearleads/<name>` against `manifest_entries`.
///
/// # Errors
/// Returns [`SeedError::Asset`] on invalid filename, missing/duplicate manifest
/// entry, byte length mismatch, or SHA-256 mismatch.
pub fn verify_and_read_asset<A: SeedAssetSource + ?Sized>(
    source: &mut A,
    manifest_entries: &[SeedManifestEntry],
    name: &str,
) -> Result<Vec<u8>, SeedError> {
    if !is_valid_asset_name(name) {
        return Err(SeedError::Asset(format!("Invalid seed asset name: {name}")));
    }
    let target_path = format!("tearleads/{name}");
    let matching: Vec<&SeedManifestEntry> = manifest_entries
        .iter()
        .filter(|entry| entry.path == target_path)
        .collect();
    let Some(entry) = matching.first() else {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    };
    if matching.len() != 1 {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    }
    let bytes = source.read_path(&target_path)?;
    if entry.bytes != (bytes.len() as u64) || entry.sha256 != seed_digest_bytes(&bytes) {
        return Err(SeedError::Asset(format!(
            "Continuity manifest mismatch: {name}"
        )));
    }
    Ok(bytes)
}
