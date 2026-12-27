//! Direct Kani bounded model-checking proof harnesses for `tearleads-core`'s
//! keying transparency verifiers (`verify_inclusion`, `verify_consistency`) and
//! lowercase-hex digest wire normalizer (`digest_from_hex`).
//!
//! These harnesses directly verify compiled production Rust across the full
//! `0..=u64::MAX` tree-size domain without modeling indirection, complementing
//! the unbounded symbolic Lean 4 proofs in `formal/lean/Tearleads/Transparency/`
//! and the bounded 32-leaf vector replays.

use std::cmp::Ordering;

use tearleads_core::transparency::{
    Checkpoint, ConsistencyProof, DIGEST_LEN, Digest, InclusionProof, Refusal, RefusalCode,
    digest_from_hex, verify_consistency, verify_inclusion,
};

const HEX_LEN: usize = DIGEST_LEN * 2;
const EXTRA_NODE: Digest = [0x5a; DIGEST_LEN];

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

fn assert_refusal_code(outcome: &Result<(), Refusal>, expected: RefusalCode) {
    assert!(matches!(outcome, Err(refusal) if refusal.code == expected));
}

fn assert_refusal(outcome: &Result<(), Refusal>, expected: RefusalCode, message: &str) {
    assert!(matches!(
        outcome,
        Err(refusal) if refusal.code == expected && refusal.message == message
    ));
}

fn check_ascii_hex(bytes: &[u8], expected: Option<Digest>) {
    let parsed = core::str::from_utf8(bytes);
    assert!(parsed.is_ok());
    if let Ok(text) = parsed {
        assert_eq!(digest_from_hex(text), expected);
    }
}

fn encode_digest_stack(digest: &Digest) -> [u8; HEX_LEN] {
    let mut out = [0_u8; HEX_LEN];
    let mut i = 0;
    while i < DIGEST_LEN {
        if let Some(&byte) = digest.get(i) {
            if let Some(hi) = out.get_mut(i * 2) {
                *hi = hex_digit(byte >> 4);
            }
            if let Some(lo) = out.get_mut(i * 2 + 1) {
                *lo = hex_digit(byte & 0x0f);
            }
        }
        i += 1;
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
    let checkpoint = Checkpoint {
        log_id: "log-a",
        tree_size: checkpoint_size,
        root_hash,
    };
    let empty_proof = InclusionProof {
        tree_size: proof_size,
        leaf_index,
        audit_path: &[],
    };

    let outcome = verify_inclusion(&leaf_hash, &checkpoint, &empty_proof);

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
        let single_cp = Checkpoint {
            log_id: "log-a",
            tree_size: 1,
            root_hash: leaf_hash,
        };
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
                    &verify_inclusion(&leaf_hash, &checkpoint, &proof),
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
/// checks. When all shape checks pass and `prev_size == 0`, returns early so
/// CBMC avoids symbolic empty-tree SHA-256 checks (covered by Bolero and vector
/// replays); shape/rollback refusals with `prev_size == 0` or `curr_size == 0`
/// are still verified directly.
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
    let shape_fails = !same_log
        || proof_prev_size != prev_size
        || proof_curr_size != curr_size
        || prev_size > curr_size;
    if !shape_fails && prev_size == 0 {
        return;
    }

    let previous = Checkpoint {
        log_id: "log-a",
        tree_size: prev_size,
        root_hash: prev_root,
    };
    let current = Checkpoint {
        log_id: if same_log { "log-a" } else { "log-b" },
        tree_size: curr_size,
        root_hash: curr_root,
    };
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

    if check_extra_nodes && prev_size >= 1 {
        let extra = [EXTRA_NODE];
        let same_size_cp = Checkpoint {
            log_id: if same_log { "log-a" } else { "log-b" },
            tree_size: prev_size,
            root_hash: curr_root,
        };
        let extra_proof = ConsistencyProof {
            previous_tree_size: prev_size,
            tree_size: prev_size,
            node_hashes: &extra,
        };
        let extra_outcome = verify_consistency(&previous, &same_size_cp, &extra_proof);
        if same_log {
            assert_refusal_code(&extra_outcome, RefusalCode::InvalidShape);
        } else {
            assert_refusal_code(&extra_outcome, RefusalCode::ObjectMismatch);
        }
    }
}

/// Proves `digest_from_hex` wire-normalization exact 64-character lowercase-hex
/// grammar acceptance, uppercase/malformed rejection, short-length (`0..=63`)
/// and over-length (`65`, `66`) rejection, and lossless roundtrip over all
/// 32-byte digests.
///
/// # Panics
/// Panics if `digest_from_hex` accepts malformed hex or fails to invert valid
/// lowercase hex.
pub fn prove_transparency_digest_from_hex_roundtrip(
    digest: Digest,
    tamper_idx: u8,
    tamper_byte: u8,
    short_len: u8,
    raw_bytes: [u8; HEX_LEN],
) {
    let encoded = encode_digest_stack(&digest);
    check_ascii_hex(&encoded, Some(digest));

    let short_slice = encoded.get(..usize::from(short_len % 64));
    assert!(short_slice.is_some());
    if let Some(short) = short_slice {
        check_ascii_hex(short, None);
    }

    let mut over_len = [b'a'; HEX_LEN + 2];
    if let Some(prefix) = over_len.get_mut(..HEX_LEN) {
        prefix.copy_from_slice(&encoded);
    }
    check_ascii_hex(&over_len, None);
    let odd_over = over_len.get(..HEX_LEN + 1);
    assert!(odd_over.is_some());
    if let Some(odd) = odd_over {
        check_ascii_hex(odd, None);
    }

    let mut tampered = encoded;
    let bad_byte = tamper_byte & 0x7f;
    let replacement = if is_lower_hex(bad_byte) {
        b'A'
    } else {
        bad_byte
    };
    if let Some(slot) = tampered.get_mut(usize::from(tamper_idx % 64)) {
        *slot = replacement;
    }
    check_ascii_hex(&tampered, None);

    let mut ascii = [0_u8; HEX_LEN];
    let mut all_valid = true;
    let mut i = 0;
    while i < HEX_LEN {
        let byte = raw_bytes.get(i).copied().unwrap_or(0) & 0x7f;
        if !is_lower_hex(byte) {
            all_valid = false;
        }
        if let Some(slot) = ascii.get_mut(i) {
            *slot = byte;
        }
        i += 1;
    }
    let candidate_str = core::str::from_utf8(&ascii);
    assert!(candidate_str.is_ok());
    if let Ok(candidate) = candidate_str {
        assert_eq!(digest_from_hex(candidate).is_some(), all_valid);
    }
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
        let shape_fails = !same_log
            || proof_prev_size != prev_size
            || proof_curr_size != curr_size
            || prev_size > curr_size;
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
    #[kani::unwind(72)]
    fn kani_transparency_digest_from_hex_roundtrip() {
        prove_transparency_digest_from_hex_roundtrip(
            kani::any(),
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
            .with_type::<(Digest, u8, u8, u8, [u8; HEX_LEN])>()
            .for_each(|(digest, idx, byte, short, raw)| {
                prove_transparency_digest_from_hex_roundtrip(*digest, *idx, *byte, *short, *raw);
            });
    }
}
