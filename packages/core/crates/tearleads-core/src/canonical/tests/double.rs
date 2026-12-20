//! The two readers of decimal numbers against each other, bit for bit.
//!
//! Where the right double is known without a reader, it is checked as well.
//! Only a text of some 655,360 bytes and more can make them differ, see
//! `only_a_very_long_text_reads_differently`.

use crate::canonical::double::{read_with_serde_json, read_with_std};
use crate::canonical::{CanonicalNumber, parse_canonical_json};
use crate::verification::KeyingVerificationError;

/// How many random numbers each test draws.
const RANDOM_NUMBERS: u32 = 20_000;

/// The bits of the double that a number is read as, or its refusal.
type Reading = Result<u64, KeyingVerificationError>;

fn reading(value: f64) -> Reading {
    CanonicalNumber::new(value).map(|number| number.get().to_bits())
}

/// What canonical JSON reads `text` as in this build.
fn canonical_reading(text: &str) -> Reading {
    parse_canonical_json(text).map(|value| value.as_number().unwrap().get().to_bits())
}

/// What `text` reads as, which both readers and this build must agree on.
fn read(text: &str) -> Reading {
    let expected = reading(read_with_std(text));
    assert_eq!(reading(read_with_serde_json(text)), expected, "{text}");
    assert_eq!(canonical_reading(text), expected, "{text}");
    expected
}

/// `SplitMix64`, so that every run draws the same numbers.
struct Random(u64);

impl Random {
    fn draw(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.draw() % limit
    }

    /// The bits of a finite double that is not negative.
    fn double(&mut self) -> u64 {
        self.below(f64::INFINITY.to_bits())
    }

    fn digits(&mut self, count: u64) -> String {
        (0..count)
            .map(|_| char::from_digit(u32::try_from(self.below(10)).unwrap(), 10).unwrap())
            .collect()
    }

    /// Any spelling of a number that JSON allows, seldom a very long one.
    fn number(&mut self) -> String {
        let longest = if self.below(50) == 0 { 900 } else { 24 };
        let sign = if self.below(4) == 0 { "-" } else { "" };
        let whole = if self.below(3) == 0 {
            "0".to_owned()
        } else {
            let count = self.below(longest);
            format!("{}{}", 1 + self.below(9), self.digits(count))
        };
        let fraction = if self.below(3) == 0 {
            String::new()
        } else {
            let count = 1 + self.below(longest);
            format!(".{}", self.digits(count))
        };
        let exponent = match self.below(6) {
            0 => format!("e{}", self.below(400)),
            1 => format!("E+{}", self.below(40)),
            2 => format!("e-{}", self.below(400)),
            3 => format!("e-{}", self.below(40)),
            _ => String::new(),
        };
        format!("{sign}{whole}{fraction}{exponent}")
    }
}

/// The decimal digits of `value * factor^times`, for a factor of at most 5.
fn power_digits(value: u64, factor: u32, times: u32) -> String {
    const LIMB: u64 = 1_000_000_000;
    let mut limbs = vec![value % LIMB, value / LIMB % LIMB, value / LIMB / LIMB];
    let mut multiply = |by: u32| {
        let mut carry = 0;
        for limb in &mut limbs {
            let product = *limb * u64::from(by) + carry;
            *limb = product % LIMB;
            carry = product / LIMB;
        }
        limbs.push(carry);
    };
    for _ in 0..times / 12 {
        multiply(factor.pow(12));
    }
    for _ in 0..times % 12 {
        multiply(factor);
    }
    let groups: Vec<String> = limbs
        .iter()
        .rev()
        .map(|limb| format!("{limb:09}"))
        .collect();
    groups.concat().trim_start_matches('0').to_owned()
}

/// The integer `digits` spells, less one.
fn one_less(digits: &str) -> String {
    let kept = digits.trim_end_matches('0');
    let (head, last) = kept.split_at(kept.len() - 1);
    let last = last.parse::<u8>().unwrap() - 1;
    let nines = "9".repeat(digits.len() - kept.len());
    format!("{head}{last}{nines}")
        .trim_start_matches('0')
        .to_owned()
}

/// Reads the point halfway from the finite double with `bits` to the next one,
/// which goes to the even one of the two, and its neighbours on both sides.
fn check_halfway(bits: u64) {
    let fraction = bits & ((1 << 52) - 1);
    // The double is `mantissa * 2^(exponent - 1075)`.
    let (mantissa, exponent) = match bits >> 52 {
        0 => (fraction, 1),
        exponent => (fraction | (1 << 52), u32::try_from(exponent).unwrap()),
    };
    let halves = 2 * mantissa + 1;
    let (digits, places) = if exponent >= 1076 {
        (power_digits(halves, 2, exponent - 1076), 0)
    } else {
        // 2^-n is 5^n / 10^n.
        (power_digits(halves, 5, 1076 - exponent), 1076 - exponent)
    };
    let double = |bits| reading(f64::from_bits(bits));
    let even = bits + (bits & 1);
    assert_eq!(read(&format!("{digits}e-{places}")), double(even));
    let places = places + 20;
    let above = format!("{digits}{:020}e-{places}", 1);
    assert_eq!(read(&above), double(bits + 1));
    let below = format!("{}{}e-{places}", one_less(&digits), "9".repeat(20));
    assert_eq!(read(&below), double(bits));
}

#[test]
fn numbers_at_the_limits_read_alike() {
    for text in [
        "0",
        "0.0",
        "0e400",
        "0e-400",
        "0.000e999999999999999999999",
        "-0.000e999999999999999999999",
        "-0",
        "-0.0",
        "-0e0",
        "1e-400",
        "-1e-400",
        "1e-999999999999999999999",
        "-1e-999999999999999999999",
        "1e400",
        "-1e400",
        "1e309",
        "-1e309",
        "1e999999999999999999999",
        "-1e999999999999999999999",
        // 2^53, 2^63, 2^64 and 2^128 and the integers around them.
        "9007199254740991",
        "9007199254740992",
        "9007199254740993",
        "9007199254740994",
        "9007199254740995",
        "-9007199254740993",
        "9007199254740993.0",
        "9223372036854775807",
        "9223372036854775808",
        "-9223372036854775808",
        "-9223372036854775809",
        "18446744073709551614",
        "18446744073709551615",
        "18446744073709551616",
        "18446744073709551617",
        "-18446744073709551616",
        "184467440737095516150",
        "340282366920938463463374607431768211455",
        "340282366920938463463374607431768211456",
        // Fifteen to twenty digits.
        "999999999999999",
        "1000000000000000",
        "1234567890123456",
        "12345678901234567",
        "123456789012345678",
        "1234567890123456789",
        "12345678901234567890",
        "0.12345678901234567890",
        "1.2345678901234567890e-300",
        // The largest double, the smallest normal one, and the smallest of all.
        "1.7976931348623157e308",
        "1.7976931348623158e308",
        "1.7976931348623159e308",
        "2.2250738585072014e-308",
        "2.2250738585072011e-308",
        "2.2250738585072009e-308",
        "4.9406564584124654e-324",
        "5e-324",
        "2.4703282292062328e-324",
        "2.4703282292062327e-324",
        // Known to be hard: just beside, or on, a point halfway.
        "1e22",
        "1e23",
        "8.5e22",
        "9.5367431640625e-7",
        "6.631236846766476e-316",
    ] {
        read(text).ok();
    }
}

#[test]
fn numbers_with_thousands_of_digits_read_alike() {
    for count in [
        17, 18, 19, 20, 40, 300, 767, 768, 769, 800, 5_000, 65_535, 65_537,
    ] {
        let zeros = "0".repeat(count);
        let one = reading(1.0);
        assert_eq!(read(&format!("1.{zeros}1")), one);
        assert_eq!(read(&format!("0.{zeros}1e{}", count + 1)), one);
        assert_eq!(read(&format!("1{zeros}e-{count}")), one);
        assert_eq!(read(&format!("{}e-{count}", "9".repeat(count))), one);
        for digit in ["3", "5", "6", "9"] {
            let digits = digit.repeat(count);
            for text in [
                format!("0.{digits}"),
                format!("{digits}e-{}", count + 300),
                format!("{digits}.{digits}e-{count}"),
                format!("0.{zeros}{digits}e{}", count + 290),
            ] {
                read(&text).ok();
            }
        }
    }
}

#[test]
fn halfway_points_go_to_the_even_neighbour() {
    // Every power of two, with the double before and the one after it.
    for exponent in 0..2047_u64 {
        let power = exponent << 52;
        check_halfway(power.saturating_sub(1));
        check_halfway(power);
        check_halfway(power + 1);
    }
    let infinity = f64::INFINITY.to_bits();
    check_halfway(infinity - 2);
    check_halfway(infinity - 1);
    let mut random = Random(1);
    for _ in 0..RANDOM_NUMBERS / 10 {
        check_halfway(random.double());
    }
}

#[test]
fn every_spelling_of_a_double_reads_as_that_double() {
    let mut random = Random(2);
    for _ in 0..RANDOM_NUMBERS {
        let bits = random.double();
        let value = f64::from_bits(bits);
        for text in [
            format!("{value}"),
            format!("{value:e}"),
            format!("{value:.16e}"),
            format!("{value:.19e}"),
            format!("{value:.24e}"),
        ] {
            assert_eq!(read(&text), Ok(bits), "{text}");
        }
    }
}

#[test]
fn random_numbers_read_alike() {
    let mut random = Random(3);
    for _ in 0..RANDOM_NUMBERS {
        read(&random.number()).ok();
        // Integers on both sides of what fits in 64 bits.
        let count = 14 + random.below(9);
        let integer = format!("{}{}", 1 + random.below(9), random.digits(count));
        read(&integer).ok();
    }
}

/// The one known difference. The standard library stops counting an exponent
/// once it has passed 65,535, so from 655,360 on its last digits are lost. Such
/// an exponent only matters if as many zeros cancel it out. `serde_json` reads
/// these texts as ECMAScript does. If this fails because the standard library
/// has learned to, the difference is gone and the test can go as well.
#[test]
fn only_a_very_long_text_reads_differently() {
    let spellings_of_one = |zeros: usize| {
        let digits = "0".repeat(zeros);
        [
            format!("0.{digits}1e{}", zeros + 1),
            format!("1{digits}e-{zeros}"),
        ]
    };
    let one = reading(1.0);
    for text in spellings_of_one(655_358) {
        assert_eq!(reading(read_with_std(&text)), one);
        assert_eq!(reading(read_with_serde_json(&text)), one);
    }
    for zeros in [655_360, 1_000_000] {
        let texts = spellings_of_one(zeros);
        for text in &texts {
            assert_eq!(reading(read_with_serde_json(text)), one);
            #[cfg(feature = "serde-json")]
            assert_eq!(canonical_reading(text), one);
        }
        assert_eq!(reading(read_with_std(&texts[0])), reading(0.0));
        assert!(read_with_std(&texts[1]).is_infinite());
    }
}
