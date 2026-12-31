//! Unit tests for `manifest_epoch_parse` wire boundary parsing and refusals.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;

use super::ManifestEpoch;
use crate::sync::SyncError;

#[test]
fn manifest_epoch_parsers_require_positive_integer_epoch_and_manifest_state() {
    assert_eq!(
        ManifestEpoch::of_projection(&json!({
            "documentManifest": { "state": { "epoch": 4 } }
        }))
        .unwrap()
        .get(),
        4
    );
    assert_eq!(
        ManifestEpoch::of_state(&json!({ "epoch": 1 }))
            .unwrap()
            .get(),
        1
    );

    for bad_proj in [
        json!({}),
        json!({ "documentManifest": {} }),
        json!({ "documentManifest": { "state": {} } }),
        json!({ "documentManifest": { "state": { "epoch": 0 } } }),
        json!({ "documentManifest": { "state": { "epoch": -2 } } }),
        json!({ "documentManifest": { "state": { "epoch": "3" } } }),
    ] {
        assert!(matches!(
            ManifestEpoch::of_projection(&bad_proj),
            Err(SyncError::Protocol(_))
        ));
    }
}
