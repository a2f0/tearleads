//! Canonical field and row key ordering matching TypeScript projector
//! definitions in `packages/app-domain/src/document-types/` so default FTS5
//! `structured_text` output matches TypeScript byte-for-byte (including when
//! documents approach the 32,768 UTF-16 code unit cap).

use std::collections::BTreeMap;

const IDENTITY_FIELD_ORDERS: &[(&str, &[&str])] = &[
    ("drivers_license", &["expirationDate", "licenseId"]),
    (
        "passport",
        &[
            "expirationDate",
            "fullName",
            "issuingCountry",
            "passportNumber",
        ],
    ),
    (
        "birth_certificate",
        &[
            "certificateNumber",
            "fullName",
            "dateOfBirth",
            "placeOfBirth",
            "parentNames",
            "issuingAuthority",
            "issueDate",
        ],
    ),
    (
        "insurance_policy",
        &[
            "policyType",
            "insurer",
            "planName",
            "policyNumber",
            "memberId",
            "groupNumber",
            "rxBin",
            "rxPcn",
            "rxGroup",
            "policyholder",
            "insured",
            "effectiveDate",
            "expirationDate",
            "agentName",
            "agentPhone",
        ],
    ),
    (
        "license",
        &[
            "licenseType",
            "holderName",
            "jurisdiction",
            "issuer",
            "licenseNumber",
            "customerId",
            "residency",
            "privileges",
            "restrictions",
            "issueDate",
            "expirationDate",
        ],
    ),
    ("blood_pressure", &["trackerName"]),
    (
        "eyeglass_prescription",
        &[
            "patientName",
            "prescriber",
            "issueDate",
            "expirationDate",
            "rightSphere",
            "rightCylinder",
            "rightAxis",
            "rightAdd",
            "rightPrism",
            "leftSphere",
            "leftCylinder",
            "leftAxis",
            "leftAdd",
            "leftPrism",
            "pupillaryDistance",
        ],
    ),
    (
        "medication",
        &[
            "medicationName",
            "strength",
            "dosageForm",
            "directions",
            "patientName",
            "prescriber",
            "pharmacy",
            "prescriptionNumber",
            "startDate",
            "endDate",
        ],
    ),
    ("weight", &["trackerName", "unit"]),
];

const ASSET_AND_FILE_FIELD_ORDERS: &[(&str, &[&str])] = &[
    (
        "tool",
        &[
            "equipmentType",
            "make",
            "model",
            "purchaseDate",
            "serialNumber",
            "warrantyExpirationDate",
            "avatarPhotoSlotId",
        ],
    ),
    (
        "appliance",
        &[
            "equipmentType",
            "make",
            "model",
            "purchaseDate",
            "serialNumber",
            "warrantyExpirationDate",
            "avatarPhotoSlotId",
        ],
    ),
    (
        "vehicle",
        &[
            "year",
            "make",
            "model",
            "vin",
            "licensePlate",
            "registrationRegion",
            "expirationDate",
            "purchaseDate",
            "purchasePrice",
            "purchaseCurrency",
            "seller",
            "avatarPhotoSlotId",
        ],
    ),
    ("json_file", &["fileName"]),
    (
        "image",
        &[
            "byteLength",
            "fileName",
            "mimeType",
            "sourceLastModified",
            "height",
            "width",
        ],
    ),
    (
        "audio",
        &[
            "byteLength",
            "fileName",
            "mimeType",
            "sourceLastModified",
            "durationMs",
        ],
    ),
    (
        "video",
        &[
            "byteLength",
            "fileName",
            "mimeType",
            "sourceLastModified",
            "durationMs",
            "height",
            "width",
        ],
    ),
    (
        "pdf",
        &[
            "byteLength",
            "fileName",
            "mimeType",
            "sourceLastModified",
            "pageCount",
        ],
    ),
    (
        "generic_file",
        &["byteLength", "fileName", "mimeType", "sourceLastModified"],
    ),
];

fn canonical_field_order(kind: &str) -> &'static [&'static str] {
    IDENTITY_FIELD_ORDERS
        .iter()
        .chain(ASSET_AND_FILE_FIELD_ORDERS.iter())
        .find_map(|&(k, order)| (k == kind).then_some(order))
        .unwrap_or(&[])
}

fn canonical_row_field_order(kind: &str) -> &'static [&'static str] {
    match kind {
        "blood_pressure" => &["recordedAt", "systolic", "diastolic", "pulse", "notes"],
        "medication" => &["takenAt", "dose", "notes"],
        "weight" => &["recordedAt", "weight", "unit", "notes"],
        "vehicle" => &[
            "serviceDate",
            "odometer",
            "odometerUnit",
            "work",
            "cost",
            "currency",
            "provider",
            "notes",
        ],
        _ => &[],
    }
}

fn order_map_entries(map: &BTreeMap<String, String>, preferred: &[&str]) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(map.len());
    for &key in preferred {
        if let Some(val) = map.get(key) {
            out.push((key.to_owned(), val.clone()));
        }
    }
    for (k, v) in map {
        if !preferred.contains(&k.as_str()) {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

pub(super) fn ordered_search_fields(
    kind: &str,
    fields: &BTreeMap<String, String>,
) -> Vec<(String, String)> {
    order_map_entries(fields, canonical_field_order(kind))
}

pub(super) fn ordered_search_row_fields(
    kind: &str,
    row_fields: &BTreeMap<String, String>,
) -> Vec<(String, String)> {
    order_map_entries(row_fields, canonical_row_field_order(kind))
}
