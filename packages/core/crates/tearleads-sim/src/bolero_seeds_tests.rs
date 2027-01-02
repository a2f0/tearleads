//! Replays the committed schedules of this crate's Bolero fuzzers.
//!
//! Pull requests run only these schedules. The nightly simulator job in
//! `.github/workflows/kani-and-fuzz.yml` searches for new ones. When a search
//! fails, Bolero prints the schedule as `Input:`; add that value to the list of
//! its fuzzer here, so that it runs in every pull request from then on.

use crate::bolero_multiuser_tests::run_multiuser_schedule;
use crate::bolero_tests::run_randomized_schedule;
use crate::error::SimError;
use crate::transparency::tests_bolero_transparency::run_transparency_bolero_schedule;

/// How many random schedules a fuzzer tries under plain `cargo test`: none, so
/// that no pull request fails on a schedule that its change did not break.
/// Setting `BOLERO_RANDOM_ITERATIONS` searches.
pub(crate) const RANDOM_SCHEDULES_BY_DEFAULT: usize = 0;

/// A world seed, then one byte for each step. Each list takes every action on
/// every device.
const MULTI_DEVICE: &[(u64, [u8; 16])] = &[
    (
        13_716_563_356_612_488_495,
        [
            186, 128, 170, 124, 210, 147, 100, 5, 88, 229, 55, 122, 206, 121, 143, 123,
        ],
    ),
    (
        10_439_860_785_844_719_016,
        [
            136, 187, 231, 194, 209, 153, 210, 77, 233, 82, 45, 251, 99, 208, 235, 42,
        ],
    ),
    (
        10_982_019_167_933_357_716,
        [
            78, 40, 58, 78, 95, 137, 79, 227, 3, 181, 253, 248, 234, 76, 59, 77,
        ],
    ),
    (
        6_434_624_408_891_230_136,
        [
            146, 34, 227, 253, 66, 179, 0, 228, 57, 5, 70, 124, 22, 15, 20, 250,
        ],
    ),
    (
        1_169_515_467_550_959_145,
        [
            28, 140, 190, 7, 106, 15, 117, 113, 185, 198, 39, 204, 197, 185, 40, 224,
        ],
    ),
    (
        9_684_399_752_051_720_575,
        [
            206, 214, 153, 101, 89, 254, 196, 73, 49, 156, 147, 46, 37, 213, 159, 76,
        ],
    ),
];

const MULTIUSER: &[(u64, [u8; 10])] = &[
    (
        932_707_829_775_317_864,
        [7, 178, 91, 157, 224, 193, 180, 117, 243, 188],
    ),
    (
        13_470_517_247_282_525_750,
        [216, 94, 14, 184, 5, 220, 177, 47, 138, 233],
    ),
    (
        6_516_682_613_240_777_411,
        [170, 195, 82, 11, 26, 161, 241, 126, 10, 63],
    ),
    (
        1_892_407_514_592_539_461,
        [236, 125, 172, 25, 127, 226, 17, 73, 179, 15],
    ),
    (
        12_703_939_253_485_871_149,
        [64, 251, 192, 18, 81, 224, 217, 88, 36, 176],
    ),
    (
        15_934_704_696_296_359_947,
        [192, 13, 233, 116, 165, 241, 95, 225, 246, 83],
    ),
];

const TRANSPARENCY: &[(u64, [u8; 8])] = &[
    (
        12_341_130_837_298_122_231,
        [182, 33, 152, 57, 116, 216, 244, 147],
    ),
    (
        17_897_052_496_214_463_045,
        [25, 82, 100, 192, 249, 17, 72, 136],
    ),
    (
        13_446_288_560_445_292_885,
        [128, 45, 28, 15, 62, 127, 134, 208],
    ),
    (
        7_928_750_005_144_650_951,
        [252, 140, 234, 99, 224, 96, 145, 18],
    ),
];

#[test]
fn bolero_committed_multi_device_schedules_preserve_all_invariants() -> Result<(), SimError> {
    MULTI_DEVICE
        .iter()
        .try_for_each(|(seed, schedule)| run_randomized_schedule(*seed, schedule))
}

#[test]
fn bolero_committed_multiuser_schedules_preserve_invariants() -> Result<(), SimError> {
    MULTIUSER
        .iter()
        .try_for_each(|(seed, schedule)| run_multiuser_schedule(*seed, schedule))
}

#[test]
fn bolero_committed_transparency_schedules_preserve_pins_and_incidents() -> Result<(), SimError> {
    TRANSPARENCY
        .iter()
        .try_for_each(|(seed, schedule)| run_transparency_bolero_schedule(*seed, *schedule))
}
