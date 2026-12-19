#![allow(clippy::unwrap_used)]

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::purge_placement::ExpectedPurgePlacement;

/// A document's signed head with links to `folders`, all directly in `TRASH`.
fn head(folders: &[&str]) -> Value {
    let paths = folders.iter().map(|id| {
        json!({ "path": [
            { "state": { "containerId": TRASH, "parentContainerId": "root" } },
            { "state": { "containerId": id, "parentContainerId": TRASH } },
        ] })
    });
    json!({
        "authorizingContainerPaths": paths.collect::<Vec<_>>(),
        "contentKeyBundle": { "contentKeyCommitment": "commitment", "contentKeyEpoch": 1 },
        "documentManifest": {
            "manifestHash": "head",
            "state": { "epoch": 1, "linkedContainerIds": folders, "organizationId": "org" },
        },
    })
}

const TRASH: &str = "trash";

/// A document in a folder that was restored here and in one that still goes must
/// be taken out of the latter alone: purging it would empty the restored folder.
#[test]
fn a_folder_that_was_taken_out_keeps_a_document_that_is_also_in_the_selection() {
    let ids = ["restored", "doomed", TRASH];
    let all: BTreeSet<String> = ids.iter().map(|id| (*id).to_owned()).collect();
    let parent = Some("root".to_owned());
    let selected = ExpectedPurgePlacement::resumed(TRASH.to_owned(), parent, None, all.clone());
    let links = selected
        .split_links(&head(&["restored", "doomed"]))
        .unwrap();
    assert_eq!(links.inside.len(), 2);
    assert_eq!(links.outside, Vec::<String>::new());

    let mut left = all;
    assert!(left.remove("restored"));
    let links = selected
        .narrowed_to(left)
        .split_links(&head(&["restored", "doomed"]))
        .unwrap();
    assert_eq!(links.inside, ["doomed"]);
    assert_eq!(links.outside, ["restored"]);
}
