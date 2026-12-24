//! A few moves in a small tree with new folders and notes, made up at random, while tries fail,
//! are put off or refused for good, and the app restarts. What the engine sends is compared with
//! every order that there is.

use super::*;
use tearleads_engine::sync::SyncError;

const FOLDERS: usize = 6;
/// The folders, and after them two notes.
const ALL: usize = 8;
const TREES: u64 = 200;
/// The parent of a folder that the server does not have yet.
const NOWHERE: usize = usize::MAX;

/// The number of the folder that each is in. The root is in itself.
type Tree = [usize; ALL];

fn is_below(tree: &Tree, folder: usize, above: usize) -> bool {
    let mut id = folder;
    while id != 0 && id != NOWHERE {
        id = tree[id];
        if id == above {
            return true;
        }
    }
    false
}

/// Whether `folder` would take something along that this device has moved out of it. A note
/// may be in a folder that it was `meant` for before, if an answer was lost.
fn takes_others_along(server: &Tree, here: &Tree, meant: &[(usize, usize)], folder: usize) -> bool {
    (1..ALL).any(|id| {
        let mut meant = meant.iter().filter(|(note, _)| *note == id);
        let is_there = is_below(server, id, folder)
            || meant.any(|(_, place)| *place == folder || is_below(server, *place, folder));
        is_there && !is_below(here, id, folder)
    })
}

/// Whether the new place of `folder` lies in `other`.
fn goes_into(here: &Tree, folder: usize, other: usize) -> bool {
    here[folder] == other || is_below(here, here[folder], other)
}

/// Whether all that is `open` can be sent in some order that takes nothing along.
fn has_safe_order(server: &Tree, here: &Tree, meant: &[(usize, usize)], open: &[usize]) -> bool {
    open.is_empty()
        || open.iter().any(|&folder| {
            let waits = open.iter().any(|&other| goes_into(here, folder, other));
            if waits || takes_others_along(server, here, meant, folder) {
                return false;
            }
            let mut after = *server;
            after[folder] = here[folder];
            let rest: Vec<usize> = open.iter().copied().filter(|id| *id != folder).collect();
            let mut meant = meant.to_vec();
            meant.retain(|(note, _)| *note != folder);
            has_safe_order(&after, here, &meant, &rest)
        })
}

struct Numbers(u64);

impl Numbers {
    fn below(&mut self, end: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        usize::try_from(self.0 % u64::try_from(end).unwrap()).unwrap()
    }
}

/// One tree, with what this device still has to send.
struct Scene {
    ids: [String; ALL],
    server: Tree,
    here: Tree,
    /// Notes, each with a folder that it was to go to before.
    meant: Vec<(usize, usize)>,
    open: Vec<usize>,
    refused: Vec<usize>,
    log: Vec<String>,
}

impl Scene {
    /// Whether it waits for something that was refused for good, or was so itself.
    fn never_goes(&self, folder: usize) -> bool {
        let mut open = self.open.iter();
        self.refused.contains(&folder)
            || open.any(|&other| goes_into(&self.here, folder, other) && self.never_goes(other))
    }

    fn close(&mut self, folder: usize) {
        self.server[folder] = self.here[folder];
        self.open.retain(|other| *other != folder);
        self.meant.retain(|(note, _)| *note != folder);
        self.log.push(format!("{folder} goes"));
    }
}

fn run_sql(device: &Device, sql: &str, value: &str) {
    exec_sql(&device.host, sql, vec![SqlValue::Text(value.to_owned())]);
}

fn local_id(document_id: &str) -> String {
    format!("local {document_id}")
}

impl Device {
    fn make_scene(&mut self, seed: u64, numbers: &mut Numbers) -> Scene {
        exec_sql(&self.host, r#"DELETE FROM "local_intents""#, Vec::new());
        let notes = [1, 2].map(|note| format!("3000000{note}-0000-4000-8000-{seed:012}"));
        let ids = [
            ROOT_ID, CTR_ID, OUTER, INNER, IN_OUTER, IN_INNER, &notes[0], &notes[1],
        ];
        let mut ids = ids.map(str::to_owned);
        for id in &ids[1..FOLDERS] {
            let (host, state) = (&self.host, &mut self.state);
            upsert_synced_ctr(host, state, id, Some(ROOT_ID), "Folder", None);
        }
        let first_new = FOLDERS - numbers.below(3);
        let (mut server, mut here) = ([0; ALL], [0; ALL]);
        let mut open = Vec::new();
        for id in 1..FOLDERS {
            let parent = numbers.below(id);
            (server[id], here[id]) = (parent, parent);
            if id >= first_new {
                ids[id] = self.create_folder_in(&ids[parent]);
                self.host.advance_ms(1);
                server[id] = NOWHERE;
                open.push(id);
            } else {
                let (host, state) = (&self.host, &mut self.state);
                upsert_synced_ctr(host, state, &ids[id], Some(&ids[parent]), "Folder", None);
            }
        }
        for note in FOLDERS..ALL {
            let parent = numbers.below(first_new);
            (server[note], here[note]) = (parent, parent);
            self.put_note_into(&local_id(&ids[note]), &ids[note], &ids[parent]);
        }
        let mut meant = Vec::new();
        let mut log = vec![format!("{server:?} {here:?}")];
        for _ in 0..3 + numbers.below(5) {
            let (folder, target) = (1 + numbers.below(ALL - 1), numbers.below(FOLDERS));
            if folder == target || here[folder] == target || is_below(&here, target, folder) {
                continue;
            }
            if folder < FOLDERS {
                self.move_folder_to(&ids[folder], &ids[target]);
            } else {
                self.take_note(&local_id(&ids[folder]), &ids[here[folder]], &ids[target]);
                meant.retain(|place| *place != (folder, target));
                // The server cannot have it in a folder that it does not have.
                if here[folder] != server[folder] && server[here[folder]] != NOWHERE {
                    meant.push((folder, here[folder]));
                }
            }
            log.push(format!("{folder} to {target}"));
            here[folder] = target;
            if !open.contains(&folder) {
                open.push(folder);
            }
        }
        Scene {
            ids,
            server,
            here,
            meant,
            open,
            refused: Vec::new(),
            log,
        }
    }

    fn next_work(&self) -> Option<Box<ReplayWorkItem>> {
        let next = || {
            let sync = self.state.sync.as_ref().unwrap();
            match select_next_eligible_intent(sync, &self.host).unwrap() {
                SelectedIntent::Run(work) | SelectedIntent::RunAgain { work, .. } => Some(work),
                _ => None,
            }
        };
        next().or_else(|| {
            self.host.advance_ms(UNTIL_NEXT_TRY_MS);
            next()
        })
    }

    fn settle(&self, lane: LocalIntentLane, id: &str) {
        let mut storage = HostStoragePort::new(&self.host);
        assert!(delete_local_intent_by_lane_subject(&mut storage, lane, id).unwrap());
        if lane == LocalIntentLane::ContainerCreate {
            for sql in [
                r#"UPDATE "containers" SET server_created_at = local_updated_at WHERE id = ?1"#,
                r#"UPDATE "local_intents" SET sync_status = 'pending'
                   WHERE sync_status = 'blocked' AND failure_code IS NULL
                     AND target_container_id = ?1"#,
            ] {
                run_sql(self, sql, id);
            }
        }
    }

    /// What becomes of a try, other than that it goes through.
    fn end_try(&mut self, work: &ReplayWorkItem, scene: &mut Scene, how: usize) {
        let ReplayWorkItem::Intent(intent) = work else {
            panic!("{:?}: {work:?}", scene.log);
        };
        let folder = scene.ids.iter().position(|id| *id == intent.subject_id);
        let now_ms = self.host.now_ms();
        let sync = self.state.sync.as_mut().unwrap();
        let what = match how {
            0 => {
                let error = SyncError::Protocol("boom".to_owned());
                sync.failed_tries.note(work, now_ms, &error);
                "fails"
            }
            1 => {
                sync.failed_tries.forget(work);
                self.pause(intent);
                "pauses"
            }
            2 => {
                sync.failed_tries = FailedTries::default();
                let _ = sync.clear_adoption_retry_backoff();
                "is forgotten, as after a restart"
            }
            _ => {
                let sql = r#"UPDATE "local_intents" SET sync_status = 'denied',
                             failure_code = 'move_access_denied' WHERE id = ?1"#;
                run_sql(self, sql, &intent.id);
                scene.refused.extend(folder);
                "is refused for good"
            }
        };
        scene.log.push(format!("{folder:?} {what}"));
    }
}

#[test]
fn nothing_is_taken_along_if_any_order_avoids_it_and_nothing_gets_stuck() {
    let mut device = Device::new();
    let mut safe_scenes = 0;
    for seed in 1..=TREES {
        let mut numbers = Numbers(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut scene = device.make_scene(seed, &mut numbers);
        let is_safe = has_safe_order(&scene.server, &scene.here, &scene.meant, &scene.open);
        safe_scenes += usize::from(is_safe && scene.open.len() > 1);
        // What is refused for good keeps nothing back, so that it can be taken along.
        let ways_to_fail = if numbers.below(3) == 0 { 4 } else { 3 };

        while let Some(work) = device.next_work() {
            device.host.advance_ms(1);
            let how = numbers.below(8);
            if how < ways_to_fail {
                device.end_try(&work, &mut scene, how);
                continue;
            }
            let ReplayWorkItem::Intent(intent) = &*work else {
                panic!("{:?}: {work:?}", scene.log);
            };
            let mut ids = scene.ids.iter();
            let folder = ids.position(|id| *id == intent.subject_id).unwrap();
            let takes_along = takes_others_along(&scene.server, &scene.here, &scene.meant, folder);
            scene.close(folder);
            let is_wrong = is_safe && scene.refused.is_empty() && takes_along;
            assert!(!is_wrong, "seed {seed}: {:?}", scene.log);
            device.settle(intent.lane, &intent.subject_id);
        }
        let mut open = scene.open.iter();
        let is_stuck = open.any(|&folder| !scene.never_goes(folder));
        assert!(
            !is_stuck,
            "seed {seed}: {:?}: {:?} left",
            scene.log, scene.open
        );
    }
    assert!(safe_scenes > 60, "{safe_scenes}");
}
