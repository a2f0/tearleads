//! Direct Kani bounded model-checking proof harnesses for `tearleads-core`'s
//! local access-manifest checkpoint verifier
//! (`check_normalized_access_manifest_local_checkpoint`).

use std::cmp::Ordering;

use tearleads_core::keying::container::access::{
    AccessManifestCheckpoint, AccessManifestLink, ChainResume, Cited,
    check_normalized_access_manifest_local_checkpoint,
};
use tearleads_core::keying::enums::AccessObjectKind;
use tearleads_core::keying::{JsString, KeyingRefusalKind, KeyingVerificationCode};

// Compact distinct hash tokens keep CBMC `memcmp` unrolling shallow while
// exercising the exact symbolic equality paths of the production verifier.
const HASH_CP: &str = "h0";
const HASH_MID: &str = "h1";
const HASH_CUR: &str = "h2";
const HASH_FORK: &str = "h3";

fn object_kind_from_byte(byte: u8) -> AccessObjectKind {
    match byte % 3 {
        0 => AccessObjectKind::Blob,
        1 => AccessObjectKind::Container,
        _ => AccessObjectKind::Document,
    }
}

/// Proves single-step local checkpoint verification over arbitrary `u32`
/// epochs: object-identity binding, rollback refusal (`cur < cp`), same-epoch
/// equivocation refusal, and strict sequential `cp + 1` hash chaining.
///
/// # Panics
/// Panics if `check_normalized_access_manifest_local_checkpoint` returns an
/// unexpected acceptance or refusal code.
pub fn prove_access_manifest_local_checkpoint_direct(
    raw_kind: u8,
    raw_cp_epoch: u32,
    raw_cur_epoch: u32,
    flags: u8,
) {
    let kind_matches = (flags & 0x01) != 0;
    let object_matches = (flags & 0x02) != 0;
    let org_matches = (flags & 0x04) != 0;
    let same_hash = (flags & 0x08) != 0;
    let good_prev_hash = (flags & 0x10) != 0;

    let kind = object_kind_from_byte(raw_kind);
    let other_kind = object_kind_from_byte((raw_kind % 3) + 1);
    // Keep epochs in `1..=u32::MAX - 2` so `epoch + 1.0` stays exact in `f64`.
    let cp_epoch = raw_cp_epoch.clamp(1, u32::MAX - 2);
    let cur_epoch = raw_cur_epoch.clamp(1, u32::MAX - 2);

    let checkpoint = AccessManifestCheckpoint {
        object_kind: kind,
        object_id: JsString::from("obj-1"),
        organization_id: JsString::from("org-1"),
        epoch: f64::from(cp_epoch),
        manifest_hash: HASH_CP,
    };
    let current = AccessManifestLink {
        object_kind: Cited::Text(if kind_matches {
            kind.as_str()
        } else {
            other_kind.as_str()
        }),
        object_id: Cited::Text(if object_matches { "obj-1" } else { "obj-2" }),
        organization_id: Cited::Text(if org_matches { "org-1" } else { "org-2" }),
        epoch: Some(f64::from(cur_epoch)),
        manifest_hash: Cited::Text(if same_hash { HASH_CP } else { HASH_CUR }),
        previous_manifest_hash: Cited::Text(if good_prev_hash { HASH_CP } else { HASH_FORK }),
    };

    let outcome =
        check_normalized_access_manifest_local_checkpoint(&current, &checkpoint, &[], None, false);

    if !kind_matches || !object_matches || !org_matches {
        assert!(matches!(
            outcome,
            Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch)
        ));
        return;
    }
    match cur_epoch.cmp(&cp_epoch) {
        Ordering::Less => {
            assert!(matches!(
                outcome,
                Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback)
            ));
        }
        Ordering::Equal if same_hash => {
            assert_eq!(outcome, Ok(None));
        }
        Ordering::Equal => {
            assert!(matches!(
                outcome,
                Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::Equivocation)
            ));
        }
        Ordering::Greater if cur_epoch == cp_epoch + 1 && good_prev_hash => {
            assert_eq!(outcome, Ok(None));
        }
        Ordering::Greater => {
            assert!(matches!(
                outcome,
                Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::StalePredecessor)
            ));
        }
    }
}

/// Proves multi-step sequential `epoch + 1` hash chaining and chunked `more` +
/// `resume` continuation across a checkpoint -> predecessor -> current chain.
///
/// # Panics
/// Panics if a valid two-step chain is rejected, a broken chain is accepted,
/// or a stale resume cursor is accepted.
pub fn prove_access_manifest_local_checkpoint_two_step_chain(
    raw_cp_epoch: u32,
    pred_epoch_offset: u8,
    cur_epoch_offset: u8,
    flags: u8,
) {
    let pred_obj_matches = (flags & 0x01) != 0;
    let pred_prev_matches = (flags & 0x02) != 0;
    let cur_prev_matches = (flags & 0x04) != 0;

    let cp_epoch = raw_cp_epoch.clamp(1, u32::MAX - 20);
    let pred_epoch = cp_epoch.saturating_add(u32::from(pred_epoch_offset % 4));
    let cur_epoch = cp_epoch.saturating_add(u32::from(cur_epoch_offset % 4) + 1);

    let checkpoint = AccessManifestCheckpoint {
        object_kind: AccessObjectKind::Container,
        object_id: JsString::from("c-1"),
        organization_id: JsString::from("org-1"),
        epoch: f64::from(cp_epoch),
        manifest_hash: HASH_CP,
    };
    let predecessor = AccessManifestLink {
        object_kind: Cited::Text("container"),
        object_id: Cited::Text(if pred_obj_matches { "c-1" } else { "c-other" }),
        organization_id: Cited::Text("org-1"),
        epoch: Some(f64::from(pred_epoch)),
        manifest_hash: Cited::Text(HASH_MID),
        previous_manifest_hash: Cited::Text(if pred_prev_matches {
            HASH_CP
        } else {
            HASH_FORK
        }),
    };
    let current = AccessManifestLink {
        object_kind: Cited::Text("container"),
        object_id: Cited::Text("c-1"),
        organization_id: Cited::Text("org-1"),
        epoch: Some(f64::from(cur_epoch)),
        manifest_hash: Cited::Text(HASH_CUR),
        previous_manifest_hash: Cited::Text(if cur_prev_matches {
            HASH_MID
        } else {
            HASH_FORK
        }),
    };

    let preds = [predecessor];
    let one_shot = check_normalized_access_manifest_local_checkpoint(
        &current,
        &checkpoint,
        &preds,
        None,
        false,
    );

    let valid_pred = pred_obj_matches && pred_epoch == cp_epoch + 1 && pred_prev_matches;
    let valid_cur = cur_epoch == cp_epoch + 2 && cur_prev_matches;

    if !pred_obj_matches {
        assert!(matches!(
            one_shot,
            Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::ObjectMismatch)
        ));
    } else if valid_pred && valid_cur {
        assert_eq!(one_shot, Ok(None));
        let expected_resume = ChainResume {
            expected_epoch: f64::from(cp_epoch + 2),
            expected_previous_manifest_hash: Cited::Text(HASH_MID),
        };
        assert_eq!(
            check_normalized_access_manifest_local_checkpoint(
                &current,
                &checkpoint,
                &preds,
                None,
                true,
            ),
            Ok(Some(expected_resume))
        );
        assert_eq!(
            check_normalized_access_manifest_local_checkpoint(
                &current,
                &checkpoint,
                &[],
                Some(expected_resume),
                false,
            ),
            Ok(None)
        );
    } else {
        assert!(matches!(
            one_shot,
            Err(ref err) if err.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::StalePredecessor)
        ));
    }

    let stale_resume = ChainResume {
        expected_epoch: f64::from(cp_epoch),
        expected_previous_manifest_hash: Cited::Text(HASH_CP),
    };
    assert!(
        check_normalized_access_manifest_local_checkpoint(
            &current,
            &checkpoint,
            &[],
            Some(stale_resume),
            false,
        )
        .is_err()
    );
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(12)]
    fn kani_access_manifest_local_checkpoint_direct() {
        prove_access_manifest_local_checkpoint_direct(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }

    #[kani::proof]
    #[kani::unwind(12)]
    fn kani_access_manifest_local_checkpoint_two_step_chain() {
        prove_access_manifest_local_checkpoint_two_step_chain(
            kani::any(),
            kani::any(),
            kani::any(),
            kani::any(),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kani_predicate_access_manifest_local_checkpoint_direct() {
        bolero::check!()
            .with_type::<(u8, u32, u32, u8)>()
            .for_each(|(kind, cp, cur, flags)| {
                prove_access_manifest_local_checkpoint_direct(*kind, *cp, *cur, *flags);
            });
    }

    #[test]
    fn kani_predicate_access_manifest_local_checkpoint_two_step_chain() {
        bolero::check!()
            .with_type::<(u32, u8, u8, u8)>()
            .for_each(|(cp, po, co, flags)| {
                prove_access_manifest_local_checkpoint_two_step_chain(*cp, *po, *co, *flags);
            });
    }
}
