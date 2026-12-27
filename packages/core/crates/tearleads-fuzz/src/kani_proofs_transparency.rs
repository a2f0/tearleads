//! Direct Kani bounded model-checking proof harnesses for `tearleads-core`'s
//! keying transparency verifiers (`verify_inclusion`, `verify_consistency`) and
//! lowercase-hex digest wire normalizer (`digest_from_hex` /
//! `digest_from_hex_bytes`).
//!
//! These harnesses directly verify compiled production Rust across the full
//! `0..=u64::MAX` tree-size domain without modeling indirection, complementing
//! the unbounded symbolic Lean 4 proofs in `formal/lean/Tearleads/Transparency/`
//! and the bounded 32-leaf vector replays.

use std::cmp::Ordering;

use tearleads_core::transparency::{
    Checkpoint, ConsistencyProof, DIGEST_LEN, Digest, InclusionProof, Refusal, RefusalCode,
    digest_from_hex, digest_from_hex_bytes, verify_consistency, verify_inclusion,
};

const HEX_LEN: usize = DIGEST_LEN * 2;
const EXTRA_NODE: Digest = [0x5a; DIGEST_LEN];
const ZERO_HEX: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const UPPER_HEX: &str = "000000000000000000000000000000000000000000000000000000000000000A";
const NON_ASCII_64: &str = "00000000000000000000000000000000000000000000000000000000000000\u{00e9}";

const fn hex_digit(nibble: u8) -> u8 {
    if nibble < 10 {
        b'0' + nibble
    } else {
        b'a' + (nibble - 10)
    }
}

const fn is_lower_hex(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'a'..=b'f')
}

const fn consistency_shape_fails(
    same_log: bool,
    prev_size: u64,
    curr_size: u64,
    proof_prev_size: u64,
    proof_curr_size: u64,
) -> bool {
    !same_log
        || proof_prev_size != prev_size
        || proof_curr_size != curr_size
        || prev_size > curr_size
}

const fn checkpoint(
    log_id: &'static str,
    tree_size: u64,
    root_hash: Digest,
) -> Checkpoint<'static> {
    Checkpoint {
        log_id,
        tree_size,
        root_hash,
    }
}

fn assert_refusal_code(outcome: &Result<(), Refusal>, expected: RefusalCode) {
    assert!(matches!(outcome, Err(refusal) if refusal.code == expected));
}

fn assert_refusal(outcome: &Result<(), Refusal>, expected: RefusalCode, message: &str) {
    assert!(matches!(
        outcome,
        Err(refusal) if refusal.code == expected && refusal.message == message
    ));
}

fn encode_digest_stack(digest: &Digest) -> [u8; HEX_LEN] {
    let mut out = [0_u8; HEX_LEN];
    let (pairs, _) = out.as_chunks_mut::<2>();
    for (pair, &byte) in pairs.iter_mut().zip(digest) {
        *pair = [hex_digit(byte >> 4), hex_digit(byte & 0x0f)];
    }
    out
}

/// Proves `verify_inclusion` check precedence, OOB refusal, single-leaf exact
/// root equality, extra-node rejection (with OOB preceding extra nodes), and
/// empty-path refusal on `size >= 2` across all `u64` checkpoint sizes, proof
/// sizes, and leaf indexes (zero panic or overflow).
///
/// The symbolic multi-size call passes a statically empty `audit_path` and the
/// extra-node calls pin `proof_size = 1`, so CBMC verifies all production Rust
/// guards over 64-bit sizes without symbolically unrolling Merkle SHA-256
/// recursion; multi-node hashing is covered by Lean 4 + vector replays +
/// Bolero/libFuzzer.
///
/// # Panics
/// Panics if `verify_inclusion` returns an unexpected outcome or refusal code.
pub fn prove_transparency_verify_inclusion_guards(
    checkpoint_size: u64,
    proof_size: u64,
    leaf_index: u64,
    leaf_hash: Digest,
    root_hash: Digest,
    check_extra_nodes: bool,
) {
    let cp = checkpoint("log-a", checkpoint_size, root_hash);
    let empty_proof = InclusionProof {
        tree_size: proof_size,
        leaf_index,
        audit_path: &[],
    };

    let outcome = verify_inclusion(&leaf_hash, &cp, &empty_proof);

    if proof_size != checkpoint_size {
        assert_refusal_code(&outcome, RefusalCode::ObjectMismatch);
    } else if leaf_index >= proof_size {
        assert_refusal_code(&outcome, RefusalCode::InvalidShape);
    } else if proof_size == 1 {
        if leaf_hash == root_hash {
            assert_eq!(outcome, Ok(()));
        } else {
            assert_refusal_code(&outcome, RefusalCode::HashMismatch);
        }
    } else {
        assert_refusal_code(&outcome, RefusalCode::MissingDependency);
    }

    if check_extra_nodes {
        let extra = [EXTRA_NODE];
        let single_cp = checkpoint("log-a", 1, leaf_hash);
        for (idx, message) in [
            (0, "transparency inclusion proof has extra audit path nodes"),
            (1, "transparency inclusion proof leafIndex is out of bounds"),
        ] {
            let proof = InclusionProof {
                tree_size: 1,
                leaf_index: idx,
                audit_path: &extra,
            };
            assert_refusal(
                &verify_inclusion(&leaf_hash, &single_cp, &proof),
                RefusalCode::InvalidShape,
                message,
            );
            if idx == 0 && checkpoint_size != 1 {
                assert_refusal_code(
                    &verify_inclusion(&leaf_hash, &cp, &proof),
                    RefusalCode::ObjectMismatch,
                );
            }
        }
    }
}

/// Proves `verify_consistency` check precedence (`log_id` mismatch ->
/// `previous_tree_size` mismatch -> `tree_size` mismatch -> `Rollback` for all
/// `prev > curr` -> same-size extra nodes / `Equivocation` / `Ok` -> empty
/// proof `MissingDependency` for all `1 <= prev < curr <= u64::MAX`, including
/// power-of-two `prev`) over arbitrary 64-bit tree sizes.
///
/// `flags`: bit 0 selects `same_log`, bit 1 enables the extra-node precedence
/// checks (pinned at constant `tree_size = 1` so `consistency_roots` and
/// `node_hash` stay statically unreachable during CBMC symbolic execution).
/// When all shape checks pass and `prev_size == 0`, returns early so CBMC
/// avoids symbolic empty-tree SHA-256 checks (covered by Bolero and
/// `refusal_tests.rs`); shape/rollback refusals with `prev_size == 0` or
/// `curr_size == 0` are still verified directly.
///
/// # Panics
/// Panics if `verify_consistency` returns an unexpected outcome or refusal code.
pub fn prove_transparency_verify_consistency_guards(
    prev_size: u64,
    curr_size: u64,
    proof_prev_size: u64,
    proof_curr_size: u64,
    prev_root: Digest,
    curr_root: Digest,
    flags: u8,
) {
    let same_log = (flags & 0x01) != 0;
    let check_extra_nodes = (flags & 0x02) != 0;
    let shape_fails = consistency_shape_fails(
        same_log,
        prev_size,
        curr_size,
        proof_prev_size,
        proof_curr_size,
    );
    if !shape_fails && prev_size == 0 {
        return;
    }

    let current_log = if same_log { "log-a" } else { "log-b" };
    let previous = checkpoint("log-a", prev_size, prev_root);
    let current = checkpoint(current_log, curr_size, curr_root);
    let empty_proof = ConsistencyProof {
        previous_tree_size: proof_prev_size,
        tree_size: proof_curr_size,
        node_hashes: &[],
    };

    let outcome = verify_consistency(&previous, &current, &empty_proof);

    if !same_log {
        assert_refusal(
            &outcome,
            RefusalCode::ObjectMismatch,
            "transparency consistency proof log id does not match",
        );
    } else if proof_prev_size != prev_size {
        assert_refusal(
            &outcome,
            RefusalCode::ObjectMismatch,
            "transparency consistency proof previous tree size does not match",
        );
    } else if proof_curr_size != curr_size {
        assert_refusal(
            &outcome,
            RefusalCode::ObjectMismatch,
            "transparency consistency proof tree size does not match",
        );
    } else {
        match prev_size.cmp(&curr_size) {
            Ordering::Greater => assert_refusal_code(&outcome, RefusalCode::Rollback),
            Ordering::Equal if prev_root != curr_root => {
                assert_refusal_code(&outcome, RefusalCode::Equivocation);
            }
            Ordering::Equal => assert_eq!(outcome, Ok(())),
            Ordering::Less => assert_refusal_code(&outcome, RefusalCode::MissingDependency),
        }
    }

    if check_extra_nodes {
        let extra = [EXTRA_NODE];
        let prev_one = checkpoint("log-a", 1, prev_root);
        let curr_one = checkpoint(current_log, 1, curr_root);
        let extra_proof = ConsistencyProof {
            previous_tree_size: 1,
            tree_size: 1,
            node_hashes: &extra,
        };
        let extra_outcome = verify_consistency(&prev_one, &curr_one, &extra_proof);
        if same_log {
            assert_refusal_code(&extra_outcome, RefusalCode::InvalidShape);
        } else {
            assert_refusal_code(&extra_outcome, RefusalCode::ObjectMismatch);
        }
    }
}

/// Proves `digest_from_hex_bytes` (the byte core of `digest_from_hex`) lossless
/// roundtrip over all 32-byte digests, exact 64-byte lowercase-hex grammar
/// acceptance/rejection across all 64-byte inputs (including uppercase and
/// non-ASCII bytes `0x80..=0xFF`), short-length (`0..=63`) and over-length
/// (`65`, `66`) rejection, plus `&str` wrapper parity on `digest_from_hex`.
///
/// # Panics
/// Panics if `digest_from_hex_bytes` or `digest_from_hex` accepts malformed
/// hex or fails to invert valid lowercase hex.
pub fn prove_transparency_digest_from_hex_roundtrip(
    digest: Digest,
    raw: [u8; HEX_LEN],
    short_len: u8,
) {
    let encoded = encode_digest_stack(&digest);
    assert_eq!(digest_from_hex_bytes(&encoded), Some(digest));

    let short_slice = encoded.get(..usize::from(short_len % 64));
    assert!(short_slice.is_some());
    if let Some(short) = short_slice {
        assert_eq!(digest_from_hex_bytes(short), None);
    }

    let mut over_len = [b'a'; HEX_LEN + 2];
    if let Some(prefix) = over_len.get_mut(..HEX_LEN) {
        prefix.copy_from_slice(&encoded);
    }
    assert_eq!(digest_from_hex_bytes(&over_len), None);
    let odd_over = over_len.get(..HEX_LEN + 1);
    assert!(odd_over.is_some());
    if let Some(odd) = odd_over {
        assert_eq!(digest_from_hex_bytes(odd), None);
    }

    let (pairs, _) = raw.as_chunks::<2>();
    let mut all_valid = true;
    for &[hi, lo] in pairs {
        if !is_lower_hex(hi) || !is_lower_hex(lo) {
            all_valid = false;
        }
    }
    assert_eq!(digest_from_hex_bytes(&raw).is_some(), all_valid);

    assert_eq!(digest_from_hex(ZERO_HEX), Some([0; DIGEST_LEN]));
    assert_eq!(digest_from_hex(UPPER_HEX), None);
    assert_eq!(NON_ASCII_64.len(), HEX_LEN);
    assert_eq!(digest_from_hex(NON_ASCII_64), None);
    assert_eq!(digest_from_hex(""), None);
}

#[cfg(kani)]
mod kani_harnesses {
    use super::*;

    #[kani::proof]
    #[kani::unwind(64)]
    fn kani_transparency_verify_inclusion_guards() {
        let checkpoint_size: u64 = kani::any();
        let proof_size: u64 = kani::any();
        let leaf_index: u64 = kani::any();
        let leaf_hash: Digest = kani::any();
        let root_hash: Digest = kani::any();
        let check_extra_nodes: bool = kani::any();
        kani::cover!(
            proof_size != checkpoint_size,
            "reaches inclusion ObjectMismatch"
        );
        kani::cover!(
            proof_size == checkpoint_size && leaf_index >= proof_size,
            "reaches inclusion OOB InvalidShape"
        );
        kani::cover!(
            proof_size == checkpoint_size && proof_size == 1 && leaf_index == 0,
            "reaches single-leaf inclusion check"
        );
        kani::cover!(
            proof_size == checkpoint_size && proof_size >= 2 && leaf_index < proof_size,
            "reaches empty-path MissingDependency"
        );
        kani::cover!(check_extra_nodes, "reaches single-leaf extra-node checks");
        prove_transparency_verify_inclusion_guards(
            checkpoint_size,
            proof_size,
            leaf_index,
            leaf_hash,
            root_hash,
            check_extra_nodes,
        );
    }

    #[kani::proof]
    #[kani::unwind(72)]
    fn kani_transparency_verify_consistency_guards() {
        let prev_size: u64 = kani::any();
        let curr_size: u64 = kani::any();
        let proof_prev_size: u64 = kani::any();
        let proof_curr_size: u64 = kani::any();
        let prev_root: Digest = kani::any();
        let curr_root: Digest = kani::any();
        let flags: u8 = kani::any();
        let same_log = (flags & 0x01) != 0;
        let check_extra_nodes = (flags & 0x02) != 0;
        let shape_fails = consistency_shape_fails(
            same_log,
            prev_size,
            curr_size,
            proof_prev_size,
            proof_curr_size,
        );
        kani::assume(shape_fails || prev_size >= 1);
        kani::cover!(!same_log, "reaches consistency log_id ObjectMismatch");
        kani::cover!(
            same_log
                && proof_prev_size == prev_size
                && proof_curr_size == curr_size
                && prev_size > curr_size,
            "reaches consistency Rollback"
        );
        kani::cover!(
            !shape_fails && prev_size == curr_size,
            "reaches same-size consistency check"
        );
        kani::cover!(
            !shape_fails && prev_size < curr_size && prev_size.is_power_of_two(),
            "reaches power-of-two consistency empty-proof MissingDependency"
        );
        kani::cover!(
            check_extra_nodes && same_log && prev_root != curr_root,
            "reaches same-size extra-node InvalidShape before Equivocation"
        );
        prove_transparency_verify_consistency_guards(
            prev_size,
            curr_size,
            proof_prev_size,
            proof_curr_size,
            prev_root,
            curr_root,
            flags,
        );
    }

    #[kani::proof]
    #[kani::unwind(36)]
    fn kani_transparency_digest_from_hex_roundtrip() {
        let digest: Digest = kani::any();
        let raw: [u8; HEX_LEN] = kani::any();
        let short_len: u8 = kani::any();
        prove_transparency_digest_from_hex_roundtrip(digest, raw, short_len);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kani_predicate_transparency_verify_inclusion_guards() {
        for (cp, pr, idx) in [
            (0_u64, 0, 0),
            (7, 0, 0),
            (1, 1, 0),
            (1, 1, 1),
            (u64::MAX, u64::MAX, 0),
            (u64::MAX, u64::MAX, u64::MAX),
        ] {
            prove_transparency_verify_inclusion_guards(cp, pr, idx, [1; 32], [1; 32], false);
            prove_transparency_verify_inclusion_guards(cp, pr, idx, [1; 32], [2; 32], true);
        }
        bolero::check!()
            .with_type::<(u64, u64, u64, Digest, Digest, bool)>()
            .for_each(|(cp, pr, idx, leaf, root, extra)| {
                prove_transparency_verify_inclusion_guards(*cp, *pr, *idx, *leaf, *root, *extra);
            });
    }

    #[test]
    fn kani_predicate_transparency_verify_consistency_guards() {
        for (prev, curr) in [
            (1_u64, 1),
            (1, 2),
            (2, 1),
            (3, 0),
            (1 << 63, u64::MAX),
            (u64::MAX, u64::MAX),
        ] {
            for flags in 0_u8..4 {
                prove_transparency_verify_consistency_guards(
                    prev, curr, prev, curr, [1; 32], [1; 32], flags,
                );
                prove_transparency_verify_consistency_guards(
                    prev, curr, prev, curr, [1; 32], [2; 32], flags,
                );
            }
        }
        bolero::check!()
            .with_type::<(u64, u64, u64, u64, Digest, Digest, u8)>()
            .for_each(|(p, c, pp, pc, pr, cr, flags)| {
                prove_transparency_verify_consistency_guards(*p, *c, *pp, *pc, *pr, *cr, *flags);
            });
    }

    #[test]
    fn kani_predicate_transparency_digest_from_hex_roundtrip() {
        bolero::check!()
            .with_type::<(Digest, [u8; HEX_LEN], u8)>()
            .for_each(|(digest, raw, short)| {
                prove_transparency_digest_from_hex_roundtrip(*digest, *raw, *short);
            });
    }
}
