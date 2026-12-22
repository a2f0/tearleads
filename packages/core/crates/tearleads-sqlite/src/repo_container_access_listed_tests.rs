//! The rights in a folder that a listing shows outside its signed place.

use tearleads_client::repos::intent_ops::new_container_move_intent;
use tearleads_client::repos::intents::upsert_local_intent;
use tearleads_client::repos::listed_places::compare_listed_place;
use tearleads_client::repos::typed_places::save_signed_place;

use super::*;

/// `sub-g` is shown in `root-f` until its signed head is read, but the server has it in
/// `orphan-shared` already.
fn list_sub_g_elsewhere(db: &mut NativeSqliteConnection) {
    seed_sample_hierarchy(db);
    save_signed_place(db, "sub-g", Some("root-f"), "[]").unwrap();
    let signed = compare_listed_place(db, "sub-g", Some("orphan-shared")).unwrap();
    assert_eq!(signed, Some(Some("root-f".to_owned())));
}

fn assert_levels(db: &mut NativeSqliteConnection, sub_g: &str, root_f: &str) {
    assert_eq!(ctr_lvl(db, "root-f"), root_f);
    assert_eq!(ctr_lvl(db, "sub-g"), sub_g);
    assert_eq!(ctr_lvl(db, "grand-h"), sub_g);
    assert_eq!(doc_lvl(db, "container-metadata", "sub-g"), sub_g);
    assert_eq!(doc_lvl(db, "documents", "loc-n"), sub_g);
}

#[test]
fn a_sweep_takes_the_rights_of_a_folder_from_where_it_was_listed() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    let none = StringSet::new();

    let levels = [("root-f", "read"), ("orphan-shared", "admin")];
    let _ = reconcile(&mut db, &levels, &none, "rev-1", T1);
    assert_levels(&mut db, "admin", "read");

    let levels = [("root-f", "admin"), ("orphan-shared", "read")];
    let _ = reconcile(&mut db, &levels, &none, "rev-2", T2);
    assert_levels(&mut db, "read", "admin");
}

#[test]
fn a_changed_folder_passes_its_rights_on_to_what_was_listed_in_it() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    for (changed, level, sub_g) in [
        ("root-f", "admin", "read"),
        ("orphan-shared", "write", "write"),
    ] {
        let mut folder = get_container(&mut db, changed).unwrap().unwrap();
        level.clone_into(&mut folder.effective_access_level);
        upsert_ctr(&mut db, folder);
        let changed = [(changed, "read")];
        let _ = propagate_container_effective_access_change(
            &mut db,
            &changed,
            &StringSet::new(),
            "rev",
            T1,
        )
        .unwrap();
        assert_levels(&mut db, sub_g, "admin");
    }
}

/// Somebody else has moved the folder while the user is moving it from its old place.
#[test]
fn the_listed_place_counts_although_the_user_is_moving_the_folder() {
    let mut db = open_db();
    list_sub_g_elsewhere(&mut db);
    let (id, from, at) = ("mv-1".to_owned(), "root-f".to_owned(), T1.to_owned());
    let waiting = new_container_move_intent(id, "sub-g", "sub-direct", from, false, at, T1);
    upsert_local_intent(&mut db, &waiting).unwrap();

    let levels = [
        ("root-f", "read"),
        ("sub-direct", "write"),
        ("orphan-shared", "admin"),
    ];
    let _ = reconcile(&mut db, &levels, &StringSet::new(), "rev-1", T1);
    assert_levels(&mut db, "admin", "read");
}
