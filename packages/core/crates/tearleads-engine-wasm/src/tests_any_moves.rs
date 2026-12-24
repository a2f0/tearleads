//! A few moves in a small tree, made up at random, while tries fail or are put off
//! and the app restarts.
//! What the engine sends is compared with every order that there is.

use super::*;
use crate::host_bridge::EngineHostCallbacks as _;
use tearleads_engine::sync::SyncError;

const IDS: [&str; 6] = [ROOT_ID, CTR_ID, OUTER, INNER, IN_OUTER, IN_INNER];
const TREES: u64 = 150;

/// The place of each folder's parent in `IDS`. The root is its own.
type Tree = [usize; 6];

fn is_below(tree: &Tree, folder: usize, above: usize) -> bool {
    let mut id = folder;
    while id != 0 {
        id = tree[id];
        if id == above {
            return true;
        }
    }
    false
}

/// Whether `folder` would take something along that this device has moved out of it.
fn takes_others_along(server: &Tree, here: &Tree, folder: usize) -> bool {
    (1..IDS.len()).any(|id| is_below(server, id, folder) && !is_below(here, id, folder))
}

/// Whether the moves can be sent in some order that takes nothing along.
fn has_safe_order(server: &Tree, here: &Tree, moved: &[usize]) -> bool {
    moved.is_empty()
        || moved.iter().any(|&folder| {
            let target = here[folder];
            let mut others = moved.iter().filter(|other| **other != folder);
            let waits = others.any(|&other| other == target || is_below(here, target, other));
            if waits || takes_others_along(server, here, folder) {
                return false;
            }
            let mut after = *server;
            after[folder] = target;
            let rest: Vec<usize> = moved.iter().copied().filter(|id| *id != folder).collect();
            has_safe_order(&after, here, &rest)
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

impl Device {
    fn put(&mut self, tree: &Tree) {
        let flat = [0; 6];
        for (id, parent) in flat
            .iter()
            .zip(IDS)
            .skip(1)
            .chain(tree.iter().zip(IDS).skip(1))
        {
            let (host, state) = (&self.host, &mut self.state);
            upsert_synced_ctr(host, state, parent, Some(IDS[*id]), "Folder", None);
        }
    }

    fn next_move(&self) -> Option<Box<ReplayWorkItem>> {
        let sync = self.state.sync.as_ref().unwrap();
        match select_next_eligible_intent(sync, &self.host).unwrap() {
            SelectedIntent::Run(work) | SelectedIntent::RunAgain { work, .. } => Some(work),
            _ => None,
        }
    }
}

#[test]
fn nothing_is_taken_along_if_any_order_avoids_it() {
    let mut device = Device::new();
    let mut safe_orders = 0;
    for seed in 1..=TREES {
        let mut numbers = Numbers(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut server: Tree = [0; 6];
        for (id, parent) in server.iter_mut().enumerate().skip(1) {
            *parent = numbers.below(id);
        }
        device.put(&server);
        let mut here = server;
        let mut moved = Vec::new();
        let mut log = vec![format!("tree {seed}: {server:?}")];
        for _ in 0..3 + numbers.below(4) {
            let (folder, target) = (1 + numbers.below(IDS.len() - 1), numbers.below(IDS.len()));
            if folder == target || here[folder] == target || is_below(&here, target, folder) {
                continue;
            }
            device.move_folder_to(IDS[folder], IDS[target]);
            log.push(format!("{folder} to {target}"));
            here[folder] = target;
            if !moved.contains(&folder) {
                moved.push(folder);
            }
        }
        let is_safe = has_safe_order(&server, &here, &moved);
        safe_orders += usize::from(is_safe && moved.len() > 1);

        while !moved.is_empty() {
            let mut work = device.next_move();
            if work.is_none() {
                device.host.advance_ms(UNTIL_NEXT_TRY_MS);
                work = device.next_move();
            }
            let work = work.unwrap_or_else(|| panic!("{log:?}: stuck"));
            let ReplayWorkItem::Intent(intent) = &*work else {
                panic!("{log:?}: {work:?}");
            };
            let folder = IDS.iter().position(|id| *id == intent.subject_id).unwrap();
            device.host.advance_ms(1);
            let now_ms = device.host.now_ms();
            let sync = device.state.sync.as_mut().unwrap();
            match numbers.below(6) {
                0 => {
                    let error = SyncError::Protocol("boom".to_owned());
                    sync.failed_tries.note(&work, now_ms, &error);
                    log.push(format!("{folder} fails"));
                }
                1 => {
                    sync.failed_tries.forget(&work);
                    let _ = sync.record_refused_move_retry(intent, now_ms);
                    log.push(format!("{folder} pauses"));
                }
                2 => {
                    sync.failed_tries = FailedTries::default();
                    let _ = sync.clear_adoption_retry_backoff();
                    log.push("restart".to_owned());
                }
                _ => {
                    log.push(format!("{folder} goes"));
                    let takes_along = takes_others_along(&server, &here, folder);
                    assert!(!(is_safe && takes_along), "{log:?}");
                    let mut storage = HostStoragePort::new(&device.host);
                    let lane = LocalIntentLane::ContainerMove;
                    let id = &intent.subject_id;
                    assert!(delete_local_intent_by_lane_subject(&mut storage, lane, id).unwrap());
                    server[folder] = here[folder];
                    moved.retain(|other| *other != folder);
                }
            }
        }
        assert_eq!(server, here, "{log:?}");
    }
    assert!(safe_orders > 50, "{safe_orders}");
}
