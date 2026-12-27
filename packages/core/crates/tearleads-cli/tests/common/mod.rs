//! Synthetic Continuity seed dataset fixture for `live_api_cli`.

use std::fs;
use std::path::Path;

use serde_json::json;
use sha2::{Digest, Sha256};
use tearleads_engine::sync::hex_lower;

// Valid 1x1 transparent PNG (67 bytes).
pub(crate) const TINY_PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
    0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
    0x42, 0x60, 0x82,
];

pub(crate) fn write_live_seed_dataset(dir: &Path, seed_phrase: &str) {
    fs::create_dir_all(dir.join("tearleads")).expect("mkdir tearleads");
    fs::write(dir.join("tearleads/avatar-bob.png"), TINY_PNG).expect("write avatar");

    let seed = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": seed_phrase,
        "organizationName": "Live Seed Household",
        "owner": {
            "id": "live-owner",
            "avatar": {
                "file": "avatar-bob.png",
                "mimeType": "image/png"
            },
            "fields": {
                "firstName": "Maya",
                "lastName": "Live",
                "email": "maya@live.example"
            }
        },
        "contacts": [
            {
                "id": "bob-builder",
                "avatar": {
                    "file": "avatar-bob.png",
                    "mimeType": "image/png"
                },
                "fields": {
                    "firstName": "Bob",
                    "lastName": "Builder"
                }
            },
            {
                "id": "dan-admin",
                "avatar": {
                    "file": "avatar-bob.png",
                    "mimeType": "image/png"
                },
                "fields": {
                    "firstName": "Dan",
                    "lastName": "Admin"
                }
            },
            {
                "id": "carol-carpenter",
                "avatar": {
                    "file": "avatar-bob.png",
                    "mimeType": "image/png"
                },
                "fields": {
                    "firstName": "Carol",
                    "lastName": "Carpenter"
                }
            }
        ],
        "files": [
            {
                "kind": "json_file",
                "fields": { "fileName": "config.json" },
                "attachments": [],
                "text": "{\"live\":true}\n"
            }
        ],
        "groups": [
            {
                "name": "Family",
                "members": ["bob-builder", "dan-admin"]
            }
        ],
        "admins": ["dan-admin"],
        "folders": [
            {
                "name": "Family",
                "icon": "theme:users",
                "linkedDocuments": ["bob-builder"],
                "primaryDocument": "bob-builder",
                "grants": [
                    {
                        "group": "Family",
                        "access": "write"
                    }
                ],
                "notes": [
                    {
                        "text": "Shared family plan\n- Owner line",
                        "additions": [
                            {
                                "author": "bob-builder",
                                "text": "- Bob joined the shared note"
                            }
                        ]
                    }
                ],
                "files": [
                    {
                        "kind": "json_file",
                        "fields": { "fileName": "shared.json" },
                        "attachments": [],
                        "text": "{\"owner\":true}\n",
                        "additions": []
                    }
                ],
                "folders": [
                    {
                        "name": "Health",
                        "notes": [
                            {
                                "text": "Shared health log\n- Owner entry",
                                "additions": [
                                    {
                                        "author": "bob-builder",
                                        "text": "- Bob logged allergy check"
                                    }
                                ]
                            }
                        ],
                        "files": [
                            {
                                "kind": "json_file",
                                "fields": { "fileName": "rx-scan.json" },
                                "attachments": [
                                    {
                                        "file": "avatar-bob.png",
                                        "mimeType": "image/png"
                                    }
                                ],
                                "text": "{\"rx\":true}\n",
                                "additions": []
                            }
                        ]
                    }
                ]
            },
            {
                "name": "Family Photos",
                "grants": [
                    {
                        "group": "Family",
                        "access": "write",
                        "grantedBy": "dan-admin"
                    }
                ],
                "notes": [],
                "files": []
            },
            {
                "name": "Porch Workshop",
                "icon": "theme:wrench",
                "grants": [
                    {
                        "user": "carol-carpenter",
                        "access": "write",
                        "grantedBy": "dan-admin"
                    }
                ],
                "notes": [
                    {
                        "text": "Porch millwork\n- Owner started cut list",
                        "additions": [
                            {
                                "author": "carol-carpenter",
                                "text": "- Carol added cedar rail dimensions"
                            }
                        ]
                    }
                ],
                "files": []
            },
            {
                "name": "Gravel Routes",
                "icon": "theme:push-pin",
                "grants": [
                    {
                        "user": "bob-builder",
                        "access": "read"
                    }
                ],
                "notes": [
                    {
                        "text": "Saturday loop\nRead-only direct user share."
                    }
                ],
                "files": []
            }
        ],
        "notes": [
            {
                "text": "Owner Root Note\nSeeded against live API."
            }
        ],
        "trash": {
            "notes": [
                {
                    "text": "Old Live Draft\nTrashed in v9."
                }
            ]
        },
        "externalShares": [
            {
                "owner": "bob-builder",
                "organizationName": "Builder Studio",
                "folders": [
                    {
                        "name": "Site Plans",
                        "access": "read",
                        "notes": [
                            {
                                "text": "Porch Blueprint\nShared from Builder Studio."
                            }
                        ]
                    }
                ]
            }
        ]
    });
    let seed_bytes = serde_json::to_vec_pretty(&seed).expect("serialize seed.json");
    let expectations_bytes = b"{}\n";
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes).expect("write seed.json");
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)
        .expect("write expectations.json");

    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": TINY_PNG.len(),
                "path": "tearleads/avatar-bob.png",
                "sha256": hex_lower(&Sha256::digest(TINY_PNG))
            },
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": hex_lower(&Sha256::digest(expectations_bytes))
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": hex_lower(&Sha256::digest(&seed_bytes))
            }
        ]
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).expect("serialize manifest.json"),
    )
    .expect("write manifest.json");
}
