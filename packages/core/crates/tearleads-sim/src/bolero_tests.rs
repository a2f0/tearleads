//! Bolero seeded randomized multi-device schedule fuzzing asserting all TLA+
//! safety invariants across concurrent edits, partitions, org pauses, tail
//! compaction, cold restarts, and WebSocket hint delivery.

use crate::bolero_seeds_tests::RANDOM_SCHEDULES_BY_DEFAULT;
use crate::{SIM_DOC_ID, SimAction, SimCluster, SimError};

#[test]
fn bolero_randomized_multi_device_schedule_preserves_all_invariants() {
    bolero::check!()
        .with_type::<(u64, [u8; 16])>()
        .with_iterations(RANDOM_SCHEDULES_BY_DEFAULT)
        .for_each(|(seed, schedule)| {
            let run = run_randomized_schedule(*seed, schedule);
            assert!(run.is_ok(), "randomized schedule failed: {run:?}");
        });
}

pub(crate) fn run_randomized_schedule(seed: u64, schedule: &[u8; 16]) -> Result<(), SimError> {
    let mut cluster = SimCluster::new(seed, 3)?;
    cluster.bootstrap_all()?;
    for (step_idx, &op) in schedule.iter().enumerate() {
        let dev_idx = usize::from(op % 3);
        let action = match (op / 3) % 10 {
            0 | 1 => SimAction::EditDocument {
                dev_idx,
                doc_id: SIM_DOC_ID.to_owned(),
                token: format!("tok-{step_idx}-d{dev_idx}"),
            },
            2 => SimAction::StepDevice { dev_idx },
            3 => SimAction::DeliverWs { dev_idx },
            4 => SimAction::SetPartition {
                dev_idx,
                partitioned: (op & 1) == 1,
            },
            5 => SimAction::SetOrgPaused {
                dev_idx,
                paused: (op & 1) == 1,
            },
            6 => SimAction::CompactTail {
                dev_idx,
                doc_id: SIM_DOC_ID.to_owned(),
            },
            7 => SimAction::CrashAndRestart { dev_idx },
            8 => SimAction::RequestDocSync {
                dev_idx,
                doc_id: SIM_DOC_ID.to_owned(),
            },
            _ => SimAction::AdvanceClock { delta_ms: 1_500 },
        };
        cluster.apply_action(action)?;
    }
    cluster.quiesce_all(8)?;
    cluster.assert_converged()
}
