#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use tearleads_client::schema::ensure_full_database_schema;
use tearleads_core::canonical::StringSet;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::deletions::purge_parse::parse_doc_placement_view;
use crate::sync::deletions::purge_placement::{ExpectedPurgePlacement, PlacementLinks};
use crate::test_support::seed_container;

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
    let all: StringSet = ids.iter().map(|id| (*id).to_owned()).collect();
    let parent = Some("root".to_owned());
    let selected = ExpectedPurgePlacement::resumed(TRASH.to_owned(), parent, None, all.clone());
    let view = parse_doc_placement_view(&head(&["restored", "doomed"])).unwrap();
    let links = selected.split_links(&view);
    assert_eq!(links.inside.len(), 2);
    assert_eq!(links.outside, Vec::<String>::new());

    let mut left = all;
    assert!(left.remove("restored"));
    let links = selected.narrowed_to(left).split_links(&view);
    assert_eq!(links.inside, ["doomed"]);
    assert_eq!(links.outside, ["restored"]);
}

#[test]
fn a_document_is_shown_in_a_folder_that_this_device_can_read_if_there_is_one() {
    let mut db = NativeSqliteConnection::open_memory().unwrap();
    ensure_full_database_schema(&mut db, 1_765_000_000_000).unwrap();
    let links = PlacementLinks {
        inside: Vec::new(),
        outside: vec!["hidden".to_owned(), "home".to_owned()],
    };
    let shown = |db: &mut _| links.shown_first(db).unwrap().cloned();
    assert_eq!(shown(&mut db).as_deref(), Some("hidden"));
    seed_container(&mut db, "home", "org", None, true);
    assert_eq!(shown(&mut db).as_deref(), Some("home"));
}
