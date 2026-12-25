//! Online `backup` when the server serves a folder, document, or attachment
//! that fails cryptographic or integrity verification.

use std::fs;
use std::path::Path;

use tearleads_client::repos::checkpoints::list_access_manifest_checkpoints_of_object;
use tearleads_client::repos::container_organization::get_listed_container_organization;
use tearleads_client::repos::containers::list_all_containers;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::restored_checkpoints::list_restored_checkpoints;
use tearleads_client::repos::watermarks::{ContainerSyncLane, get_container_sync_watermark};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::targets::TargetName;

use crate::cli_online_sync_tests::make_loopback_env;
use crate::error::CliError;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_mock_crypto::{
    BLOB_ATT_ID, CTR_CHILD, CTR_ROOT, CTR_TEAM, DOC_NOTE, DOC_TEAM, ORG_PERSONAL, ORG_TEAM,
};
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::run_cli;
use crate::test_support::{MockIo, TempDirGuard, argv, make_identity};

const FILL: u8 = 0x5B;
const NOTE: &str = "/My Vault/Projects/Roadmap.md";
const TEAM_NOTE: &str = "/Team Space/Standup.md";
const OBJECTS: [(&str, &str); 5] = [
    ("container", CTR_ROOT),
    ("container", CTR_CHILD),
    ("container", CTR_TEAM),
    ("document", DOC_NOTE),
    ("document", DOC_TEAM),
];

/// What one command did.
#[derive(Debug)]
struct Ran {
    exit_code: u8,
    text: String,
}

/// What a store holds: its folders, notes, documents, checkpoints, incidents,
/// and any remembered `container_organization` watermarks for pruned folders.
#[derive(Debug, Default, PartialEq, Eq)]
struct Held {
    folders: Vec<String>,
    notes: Vec<String>,
    documents: Vec<String>,
    checkpoints: Vec<String>,
    incident_objects: Vec<String>,
    remembered_pruned_orgs: Vec<String>,
}

fn run(server: &OnlineSyncMockServer, data_dir: &Path, args: &[&str]) -> Result<Ran, CliError> {
    let (mut env, _) = make_loopback_env(Some(data_dir.to_path_buf()), server, FILL)?;
    let mut io = MockIo::new();
    let mut args = args.to_vec();
    args.extend(["--env", "development"]);
    let result = run_cli(&argv(&args), &mut env, &mut io);
    let mut text = io.stdout_str() + &io.stderr.join("\n");
    if let Err(err) = &result {
        text = format!("{text}\nerror: {err}");
    }
    Ok(Ran {
        exit_code: result.map_or_else(|err| err.exit_code(), |()| 0),
        text,
    })
}

fn open_test_store(data_dir: &Path) -> Result<NativeAccountStore, CliError> {
    let id = make_identity(FILL)?;
    Ok(NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Development,
        &id.fingerprint,
        &id.secret_key,
        1_775_044_800_000,
    )?)
}

fn held_in(server: &OnlineSyncMockServer, data_dir: &Path) -> Result<Held, CliError> {
    let mut store = open_test_store(data_dir)?;
    let mut held = Held::default();
    for folder in list_all_containers(store.db_mut())? {
        held.folders.push(folder.id);
    }
    for (kind, object) in OBJECTS {
        if !list_access_manifest_checkpoints_of_object(store.db_mut(), kind, object)?.is_empty() {
            held.checkpoints.push(object.to_owned());
        }
        if kind == "document"
            && find_document_by_server_id(store.db_mut(), DOCUMENTS_APP_KIND, object)?.is_some()
        {
            held.documents.push(object.to_owned());
        }
        if kind == "container"
            && !held.folders.iter().any(|id| id == object)
            && get_listed_container_organization(store.db_mut(), object)?.is_some()
        {
            held.remembered_pruned_orgs.push(object.to_owned());
        }
    }
    for incident in list_security_incidents(store.db_mut(), 32)? {
        if let Some(obj_id) = incident.object_id {
            held.incident_objects.push(obj_id);
        }
    }
    held.incident_objects.sort();
    held.incident_objects.dedup();
    store.close_now();
    for path in [NOTE, TEAM_NOTE] {
        if run(server, data_dir, &["fs", "cat", path])?.exit_code == 0 {
            held.notes.push(path.to_owned());
        }
    }
    Ok(held)
}

/// What an archive holds, read from an empty device it was restored to. That device has
/// verified nothing yet, so its checkpoints are those that the archive names.
fn held_in_archive(
    server: &OnlineSyncMockServer,
    tmp: &TempDirGuard,
    archive: &Path,
) -> Result<Option<Held>, CliError> {
    if !archive.exists() {
        return Ok(None);
    }
    let name = archive.file_stem().unwrap_or_default().to_string_lossy();
    let data_dir = tmp.path().join(format!("restored-{name}"));
    fs::create_dir_all(&data_dir)?;
    let restored = run(
        server,
        &data_dir,
        &["restore", &archive.to_string_lossy(), "--force"],
    )?;
    assert_eq!(restored.exit_code, 0, "{}", restored.text);
    let mut named = Vec::new();
    let mut store = open_test_store(&data_dir)?;
    for (kind, object) in OBJECTS {
        if !list_restored_checkpoints(store.db_mut(), kind, object)?.is_empty() {
            named.push(object.to_owned());
        }
    }
    store.close_now();
    let mut held = held_in(server, &data_dir)?;
    assert_eq!(held.checkpoints, Vec::<String>::new());
    held.checkpoints = named;
    Ok(Some(held))
}

struct DamagedBackupRun {
    ran: Ran,
    archive: Option<Held>,
    offline_archive: Option<Held>,
    store_held: Held,
    root_parent_watermark_present: bool,
    child_docs_watermark_present: bool,
    team_docs_watermark_present: bool,
}

fn set_damaged(server: &OnlineSyncMockServer, items: &[&str]) {
    if let Ok(mut ids) = server.counters.damaged.lock() {
        ids.clear();
        ids.extend(items.iter().map(|it| (*it).to_owned()));
    }
}

fn run_backup_to(
    server: &OnlineSyncMockServer,
    data_dir: &Path,
    archive: &Path,
    extra: &[&str],
) -> Result<Ran, CliError> {
    let dest = archive.to_string_lossy().into_owned();
    let mut args = vec!["backup", dest.as_str()];
    args.extend_from_slice(extra);
    args.push("--no-password");
    run(server, data_dir, &args)
}

fn back_up_with_damaged(
    damaged: &str,
    also_damaged: &[&str],
) -> Result<DamagedBackupRun, CliError> {
    let server =
        OnlineSyncMockServer::start(FILL, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("damaged-item")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    let mut all_damaged = vec![damaged];
    all_damaged.extend_from_slice(also_damaged);
    set_damaged(&server, &all_damaged);

    let archive = tmp.path().join("online.tbu");
    let ran = run_backup_to(&server, &data_dir, &archive, &[])?;
    let in_archive = held_in_archive(&server, &tmp, &archive)?;
    let store_held = held_in(&server, &data_dir)?;

    let mut store = open_test_store(&data_dir)?;
    let root_parent_watermark_present =
        get_container_sync_watermark(store.db_mut(), &ContainerSyncLane::Parent(None))?.is_some();
    let child_docs_watermark_present = get_container_sync_watermark(
        store.db_mut(),
        &ContainerSyncLane::Documents(CTR_CHILD.to_owned()),
    )?
    .is_some();
    let team_docs_watermark_present = get_container_sync_watermark(
        store.db_mut(),
        &ContainerSyncLane::Documents(CTR_TEAM.to_owned()),
    )?
    .is_some();
    store.close_now();

    let offline = tmp.path().join("offline.tbu");
    let offline_ran = run_backup_to(&server, &data_dir, &offline, &["--offline"])?;
    assert_eq!(offline_ran.exit_code, 0, "{}", offline_ran.text);
    let offline_archive = held_in_archive(&server, &tmp, &offline)?;

    Ok(DamagedBackupRun {
        ran,
        archive: in_archive,
        offline_archive,
        store_held,
        root_parent_watermark_present,
        child_docs_watermark_present,
        team_docs_watermark_present,
    })
}

impl Held {
    fn of(
        folders: &[&str],
        notes: &[&str],
        documents: &[&str],
        checkpoints: &[&str],
        incident_objects: &[&str],
    ) -> Self {
        let to_vec = |items: &[&str]| items.iter().map(|it| (*it).to_owned()).collect();
        Self {
            folders: to_vec(folders),
            notes: to_vec(notes),
            documents: to_vec(documents),
            checkpoints: to_vec(checkpoints),
            incident_objects: to_vec(incident_objects),
            remembered_pruned_orgs: Vec::new(),
        }
    }
}

fn assert_partial_backup(
    out: &DamagedBackupRun,
    named: &[&str],
    expected: &Held,
) -> Result<(), CliError> {
    assert_ne!(out.ran.exit_code, 0, "an incomplete backup looks complete");
    let Some(held) = out.archive.as_ref() else {
        return Err(CliError::Runtime(format!("no archive: {}", out.ran.text)));
    };
    for id in named {
        assert!(
            out.ran.text.contains(id),
            "{id} not named: {}",
            out.ran.text
        );
    }
    assert_eq!(held, expected);
    assert_eq!(&out.store_held, expected);
    assert_eq!(out.offline_archive.as_ref(), Some(expected));
    Ok(())
}

#[derive(Clone, Copy)]
enum DamagedCase {
    TeamFolder,
    NoteDocument,
    RootFolder,
}

fn run_damaged_case(case: DamagedCase) -> Result<DamagedBackupRun, CliError> {
    let (damaged, named, expected) = match case {
        DamagedCase::TeamFolder => (
            CTR_TEAM,
            &[CTR_TEAM][..],
            Held::of(
                &[CTR_CHILD, CTR_ROOT],
                &[NOTE],
                &[DOC_NOTE],
                &[CTR_ROOT, CTR_CHILD, DOC_NOTE],
                &[CTR_TEAM],
            ),
        ),
        DamagedCase::NoteDocument => (
            DOC_NOTE,
            &[DOC_NOTE][..],
            Held::of(
                &[CTR_CHILD, CTR_ROOT, CTR_TEAM],
                &[TEAM_NOTE],
                &[DOC_TEAM],
                &[CTR_ROOT, CTR_CHILD, CTR_TEAM, DOC_TEAM],
                &[DOC_NOTE],
            ),
        ),
        DamagedCase::RootFolder => (
            CTR_ROOT,
            &[CTR_ROOT, CTR_CHILD][..],
            Held::of(
                &[CTR_TEAM],
                &[TEAM_NOTE],
                &[DOC_TEAM],
                &[CTR_TEAM, DOC_TEAM],
                &[CTR_CHILD, CTR_ROOT],
            ),
        ),
    };
    let out = back_up_with_damaged(damaged, &[])?;
    assert_partial_backup(&out, named, &expected)?;
    Ok(out)
}

#[test]
fn a_damaged_folder_does_not_stop_the_backup_of_the_others() -> Result<(), CliError> {
    let out = run_damaged_case(DamagedCase::TeamFolder)?;
    assert!(!out.root_parent_watermark_present);
    assert!(out.child_docs_watermark_present);
    Ok(())
}

#[test]
fn a_damaged_document_does_not_stop_the_backup_of_the_others() -> Result<(), CliError> {
    let out = run_damaged_case(DamagedCase::NoteDocument)?;
    assert!(out.root_parent_watermark_present);
    assert!(!out.child_docs_watermark_present);
    assert!(out.team_docs_watermark_present);
    Ok(())
}

#[test]
fn a_damaged_root_folder_does_not_stop_the_backup_of_the_others() -> Result<(), CliError> {
    let out = run_damaged_case(DamagedCase::RootFolder)?;
    assert!(!out.root_parent_watermark_present);
    assert!(out.team_docs_watermark_present);
    Ok(())
}

#[test]
fn a_damaged_organization_policy_does_not_stop_the_backup_of_the_others() -> Result<(), CliError> {
    let out = back_up_with_damaged(ORG_TEAM, &[])?;
    let expected = Held::of(
        &[CTR_CHILD, CTR_ROOT],
        &[NOTE],
        &[DOC_NOTE],
        &[CTR_ROOT, CTR_CHILD, DOC_NOTE],
        &[],
    );
    assert_partial_backup(&out, &[ORG_TEAM], &expected)?;
    assert!(!out.root_parent_watermark_present);
    assert!(out.child_docs_watermark_present);
    Ok(())
}

#[test]
fn all_damaged_folders_abort_without_writing_empty_archive() -> Result<(), CliError> {
    let out = back_up_with_damaged(CTR_ROOT, &[CTR_TEAM])?;
    assert_ne!(out.ran.exit_code, 0);
    assert!(
        out.archive.is_none(),
        "empty archive must not be written when every folder failed verification: {}",
        out.ran.text
    );
    for id in [CTR_ROOT, CTR_CHILD, CTR_TEAM] {
        assert!(
            out.ran.text.contains(id),
            "missing {id} in {}",
            out.ran.text
        );
    }
    assert_eq!(out.store_held.folders, Vec::<String>::new());
    assert_eq!(out.store_held.documents, Vec::<String>::new());
    assert_eq!(out.store_held.remembered_pruned_orgs, Vec::<String>::new());
    assert_eq!(
        out.store_held.incident_objects,
        [CTR_CHILD, CTR_ROOT, CTR_TEAM]
    );
    Ok(())
}

#[test]
fn a_damaged_attachment_does_not_stop_the_backup_of_notes() -> Result<(), CliError> {
    let out = back_up_with_damaged(BLOB_ATT_ID, &[])?;
    assert_ne!(
        out.ran.exit_code, 0,
        "incomplete blob backup must exit non-zero"
    );
    let Some(held) = out.archive else {
        return Err(CliError::Runtime(format!("no archive: {}", out.ran.text)));
    };
    assert!(
        out.ran.text.contains(DOC_NOTE),
        "owning document not named: {}",
        out.ran.text
    );
    assert_eq!(held.notes, [NOTE, TEAM_NOTE]);
    assert_eq!(held.documents, [DOC_NOTE, DOC_TEAM]);
    assert_eq!(
        held.checkpoints,
        [CTR_ROOT, CTR_CHILD, CTR_TEAM, DOC_NOTE, DOC_TEAM]
    );
    Ok(())
}

#[test]
fn repaired_items_sync_cleanly_and_verified_data_survives_later_tampering() -> Result<(), CliError>
{
    let server =
        OnlineSyncMockServer::start(FILL, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("repair-and-keep")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;

    // 1. First backup with CTR_TEAM damaged: backs up personal vault only, exits non-zero.
    set_damaged(&server, &[CTR_TEAM]);
    let first = tmp.path().join("first.tbu");
    assert_ne!(run_backup_to(&server, &data_dir, &first, &[])?.exit_code, 0);
    assert_eq!(held_in(&server, &data_dir)?.notes, [NOTE]);

    // 2. Server stops damaging CTR_TEAM: second backup on same store recovers everything cleanly.
    set_damaged(&server, &[]);
    let second = tmp.path().join("second.tbu");
    let ran2 = run_backup_to(&server, &data_dir, &second, &[])?;
    assert_eq!(ran2.exit_code, 0, "{}", ran2.text);
    let Some(held2) = held_in_archive(&server, &tmp, &second)? else {
        return Err(CliError::Runtime("missing second archive".to_owned()));
    };
    assert_eq!(held2.notes, [NOTE, TEAM_NOTE]);
    assert_eq!(held2.folders, [CTR_CHILD, CTR_ROOT, CTR_TEAM]);

    // 3. Server later damages CTR_TEAM and DOC_NOTE: backup exits non-zero and warns,
    //    but MUST NOT wipe previously verified local copies from the store or archive.
    set_damaged(&server, &[CTR_TEAM, DOC_NOTE]);
    let third = tmp.path().join("third.tbu");
    let ran3 = run_backup_to(&server, &data_dir, &third, &[])?;
    assert_ne!(ran3.exit_code, 0);
    assert!(ran3.text.contains(CTR_TEAM), "{}", ran3.text);
    assert!(ran3.text.contains(DOC_NOTE), "{}", ran3.text);
    let Some(held3) = held_in_archive(&server, &tmp, &third)? else {
        return Err(CliError::Runtime("missing third archive".to_owned()));
    };
    assert_eq!(held3.notes, [NOTE, TEAM_NOTE]);
    assert_eq!(held3.folders, [CTR_CHILD, CTR_ROOT, CTR_TEAM]);
    assert!(held3.incident_objects.contains(&CTR_TEAM.to_owned()));
    assert!(held3.incident_objects.contains(&DOC_NOTE.to_owned()));
    Ok(())
}

#[test]
fn backup_prunes_unverified_folder_left_by_earlier_failed_ls() -> Result<(), CliError> {
    let server =
        OnlineSyncMockServer::start(FILL, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("ls-then-backup")?;
    let data_dir = tmp.path().join("data");
    fs::create_dir_all(&data_dir)?;
    set_damaged(&server, &[CTR_TEAM]);

    assert_ne!(run(&server, &data_dir, &["ls"])?.exit_code, 0);

    let archive = tmp.path().join("after-ls.tbu");
    let bk_ran = run_backup_to(&server, &data_dir, &archive, &[])?;
    assert_ne!(bk_ran.exit_code, 0);
    let Some(held) = held_in_archive(&server, &tmp, &archive)? else {
        return Err(CliError::Runtime(format!("no archive: {}", bk_ran.text)));
    };
    assert_eq!(held.folders, [CTR_CHILD, CTR_ROOT]);
    assert_eq!(held.notes, [NOTE]);

    // Filtering to the healthy organization succeeds cleanly with exit code 0.
    let personal_dir = tmp.path().join("personal");
    fs::create_dir_all(&personal_dir)?;
    let personal_archive = tmp.path().join("personal.tbu");
    let personal_ran = run_backup_to(
        &server,
        &personal_dir,
        &personal_archive,
        &["--org", ORG_PERSONAL],
    )?;
    assert_eq!(personal_ran.exit_code, 0, "{}", personal_ran.text);
    Ok(())
}
