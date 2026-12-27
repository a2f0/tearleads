//! Reconciled single-slot wakeup timer state for [`super::WasmSyncDriverState`].

use tearleads_client::execution::HostEffect;

/// Closed state of the single reconciled wakeup timer slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WakeupTimerState {
    Idle,
    Armed { timer_id: u64, fire_at_ms: u64 },
}

impl WakeupTimerState {
    pub(super) fn consume_fired(&mut self, timer_id: u64) -> bool {
        match *self {
            Self::Armed { timer_id: id, .. } if id == timer_id => {
                *self = Self::Idle;
                true
            }
            _ => false,
        }
    }

    pub(super) fn reconcile(
        &mut self,
        next_timer_id: &mut u64,
        now_ms: u64,
        desired_at_ms: Option<u64>,
        effects: &mut Vec<HostEffect>,
    ) {
        match (*self, desired_at_ms) {
            (Self::Idle, None) => {}
            (Self::Armed { timer_id, .. }, None) => {
                *self = Self::Idle;
                effects.push(HostEffect::CancelTimer { timer_id });
            }
            (Self::Armed { fire_at_ms, .. }, Some(target)) if fire_at_ms == target => {}
            (prev, Some(target)) => {
                if let Self::Armed { timer_id, .. } = prev {
                    effects.push(HostEffect::CancelTimer { timer_id });
                }
                let timer_id = *next_timer_id;
                *next_timer_id = next_timer_id.saturating_add(1);
                *self = Self::Armed {
                    timer_id,
                    fire_at_ms: target,
                };
                effects.push(HostEffect::ScheduleTimer {
                    timer_id,
                    delay_ms: target.saturating_sub(now_ms),
                });
            }
        }
    }
}
