use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::replay;

#[test]
fn the_history_index_leaf_answers_as_the_typescript_did() {
    let ran = replay(
        include_str!("../vectors/principal/history_index_leaf.jsonl"),
        |operation, args| {
            assert_eq!(operation, "principalHistoryIndexLeaf");
            history_index_leaf(args.value("state")).map(|digest| encode_lower_hex(&digest).into())
        },
    );
    assert!(ran > 150, "{ran} vectors ran");
}

#[path = "collection_tests.rs"]
mod collection_tests;
#[path = "port_tests.rs"]
mod port_tests;
#[path = "vector_tests.rs"]
mod vector_tests;
