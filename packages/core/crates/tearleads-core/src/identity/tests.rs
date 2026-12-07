//! Vectors for seed phrases and the keys they derive.
//!
//! The key fingerprints, seeds, and text-handling outcomes were captured from
//! the TypeScript implementation this module replaced (`@scure/bip39` 2.4.0
//! and `@noble/hashes` 2.4.0 at main `e2cd2f1a9`), with the seeds cross-checked
//! against Node's `hkdfSync`. A recovery phrase must keep deriving these keys.

use super::*;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;

struct Vector {
    entropy: &'static str,
    phrase: &'static str,
    signing_seed: &'static str,
    encapsulation_seed: &'static str,
    signing_public: &'static str,
    signing_secret: &'static str,
    encapsulation_public: &'static str,
    encapsulation_secret: &'static str,
}

/// The eight 256-bit entropies of the BIP-39 reference vectors with their
/// reference phrases, then the pair `identitySeedPhraseCompatibility.test.ts`
/// pins (its second entry is the all-ones reference vector).
const VECTORS: &[Vector] = &[
    Vector {
        entropy: "0000000000000000000000000000000000000000000000000000000000000000",
        phrase: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
        signing_seed: "5a8ca7d2d4269e0ed9472a79d101c1aced95ac877dfe9f3acffc0ab20e84aeba",
        encapsulation_seed: "aed56db214812a8f6d12f92ce5f0222ff02d50dfb4e20169998836011e0d8d9761a3788354d5a63d65bdd6dcdf22f2fe34770f7d33dce3f916c96fe8f4b8ba8c",
        signing_public: "d7455d9e8f93c3e330e14cc0e20ddd7263684dff31e0109379c8db561fe03ab8",
        signing_secret: "bfd9a50fc190f0009dd37b9ee6236582e50fc7bd6efee4267fefb2913ceb5a55",
        encapsulation_public: "db785489770aa787982a6b8885f385ad9116a40889062c46c10d2b97bee06a9b",
        encapsulation_secret: "7d11d9d3627cc38c4ffa46d47e2773ba7084ecb668ac58efbdeb03d24d2d35d8",
    },
    Vector {
        entropy: "7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f",
        phrase: "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
        signing_seed: "bbef23a82ea0822611d164975dec9df6165c26342a1262948c1d8dd50a55ba56",
        encapsulation_seed: "c95bc720843b353a2445e94602598daac2791baf1b4c9fe1bcfe039407c224ed31fe9756a3598a034a18882e7fe49a6fb3208b1e060ee005a27469e25f20e4ac",
        signing_public: "c5c5a029bce009745e41abec283c316011107d3f1e48a985de935d05cf2de813",
        signing_secret: "7625eb1d06dab3ebf2a65f7d4a9a561f9a91c4e5341b2ac672360dcce480f53f",
        encapsulation_public: "d8a14599d69a47eb51d04bb82eaed0021f920c00b4bd0204be679947666578e5",
        encapsulation_secret: "cb7ce6e8a09668114ae078473136f39f9400fea5f91aa42682a9c40e92265ed0",
    },
    Vector {
        entropy: "8080808080808080808080808080808080808080808080808080808080808080",
        phrase: "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless",
        signing_seed: "efc29208630fb28ba89bab359573c4edb6629387fe1f6be84649785c2e7fe414",
        encapsulation_seed: "f3d5e75602dc793e16afd0ae937e2ca00e40a3437caad62a666a36a49e4eb4ecdfee7b7b4df6d4a31ac917ef66a01cf15a2f1041fa34618644145bc2028a4f0d",
        signing_public: "3bb1df74abd5a5b79709a963ee72302311840581f4ca9912aed7c6f6736c89d2",
        signing_secret: "0f3ce9bd63c73ed72a22f7dd5fe8f9f91323e45dc95c2cac82ee2a1a67356b82",
        encapsulation_public: "173798093bd8f2f1355e3080ecf5a1bc4422234002ac149d855a2ba087543e35",
        encapsulation_secret: "e2aff450e798b38c99cced34b0af9b44fb4cf65ae977c64926a1390a0a2d8be3",
    },
    Vector {
        entropy: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        phrase: "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote",
        signing_seed: "ea203e93903ddc4323210d326623281f4f961285f2582772e2a28258e70f4d72",
        encapsulation_seed: "d8906de942ada2db82b5fba702dfd577338f090b125705cdcdb58eddd2fa9c50805cbffe328df1acceeae18bd4a403c0a386ffdd4214f094b7af0fc00d39a150",
        signing_public: "5c265c2c8aaee3309e7f46e9bcc571f0b1ccac28143c6126dda550189c197519",
        signing_secret: "395ffe51aa0afd0a4861a7f7015a3f552207a76dc583e6025adb2bb6962f8c34",
        encapsulation_public: "8aaf4a137f640e4a6f3b1a00053ea39f42e497600909361ab8477ba910ab57d7",
        encapsulation_secret: "308bec3fc6ec4584f80c4cd9fa7029f17d5d0502148ec8f4e1bfb58d1d4f74a8",
    },
    Vector {
        entropy: "68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c",
        phrase: PHRASE,
        signing_seed: "f8ea14c4e4c2b12266a327f77ae986c9a1be75348a9295c8cf63cc4db2196fb2",
        encapsulation_seed: "1153517bafe9ee372de762690245f1537fd5972139b9e6fed06cef17c9095f8ba821fef3ff1174aceb5f242bc9fe110a563db7223e0f368669737f0ec7272beb",
        signing_public: PHRASE_SIGNING_PUBLIC,
        signing_secret: "c868dfcfc1a8516f1947bbed1e25c8274d42099e6659f499fd73bd3bf74b7774",
        encapsulation_public: "2fd8eee833677cb1da279a527a2fde1d88ec217ddc753c14bb1bd0d9f3b1969f",
        encapsulation_secret: "6540ea37e03c57e032c090b6067eaa17cd68f424db59b03ec6f5614792c3fb54",
    },
    Vector {
        entropy: "9f6a2878b2520799a44ef18bc7df394e7061a224d2c33cd015b157d746869863",
        phrase: "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside",
        signing_seed: "ed05774aa53b35e82ef535d38906fe17b81eebd1705109ced99816d10d0b716d",
        encapsulation_seed: "dac95870b99c4c2da9433fb8d4dbaee8ddd51c51fc179d9de0d8d556e8989358ff073e4df7830c05eb5225019a5384116990e9b15b1e9ec91f835082da96ae0c",
        signing_public: "f60f0a130ae706386b7686c1ce6b2be895e24feacacba39d2b0fb0ed4582d412",
        signing_secret: "e2841aa3b5640924a6376e4594eb57158b1f5b0ea55c808758406f83afef2424",
        encapsulation_public: "9722278e4c26013ce1ae1584521c977ebe2c1023ae2edfd9c1eb42f114f46429",
        encapsulation_secret: "65b383e26ed5684acbfba854b031b716824f20e25359eef1c4d604fb49c2bba4",
    },
    Vector {
        entropy: "066dca1a2bb7e8a1db2832148ce9933eea0f3ac9548d793112d9a95c9407efad",
        phrase: "all hour make first leader extend hole alien behind guard gospel lava path output census museum junior mass reopen famous sing advance salt reform",
        signing_seed: "e70ba6b8d92e3a024071dd4a950d953f5fa1951c43e6841600631a685aa8edc0",
        encapsulation_seed: "df763d9dd4914fe12b20b7251069e008ca467f8f498d63b3c2dad4c50e35c6aad397c6b11a4f228288596636b604d03b3faed0714c524d90f48b414d959fd180",
        signing_public: "a0ed49fdf34cbdbd296fc30cd4c71a9861d3615d4e932fd7c770f29118c80ce4",
        signing_secret: "7993c18ae5c9c41a2d7bf38ed3a66cbed73cc7f7a8366527f196b9e8d65f894e",
        encapsulation_public: "bb32126eaa918eeceecdd14e5c0f64d083fa230ee7535fe9bae10e15af0dd08d",
        encapsulation_secret: "1f91051c830cd52fdf7270a489c475d952a70ba11e6a3b59a913aeb3a9f17b73",
    },
    Vector {
        entropy: "f585c11aec520db57dd353c69554b21a89b20fb0650966fa0a9d6f74fd989d8f",
        phrase: "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold",
        signing_seed: "62c174a982c86365c66cc6cc17f35469aa8b7fba7b40b760961f2276dae2e91f",
        encapsulation_seed: "cd86d1aa5063f11a6969e33c24c9acb1948a5fd382b0880651031a65722b4e5e94c81852101010ec59bb8c779c6a497b526cbdd56b94f0d2534508a94f2aff33",
        signing_public: "82ec743f2964f7fca43b707c765ae99b885f65394e9f131e0f3545af82effa3f",
        signing_secret: "c7ca0e93bfa3be15518c43192f189fbe6593f8b426d7efdbcba6f0c7478a2394",
        encapsulation_public: "e79f2ba82ac433c062134e5891accec339963da2a4a00d9545e6c403526cdd13",
        encapsulation_secret: "9fc6ed321ffdd972cbf24daaf6ffce728cecde0cf890660ed4da445e5957d4a2",
    },
    Vector {
        entropy: "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f",
        phrase: "abandon amount liar amount expire adjust cage candy arch gather drum bullet absurd math era live bid rhythm alien crouch range attend journey unaware",
        signing_seed: "511e184f5e40b290b50f7dc34f8dabeb9724406876489bc5315bcea1829a7bb0",
        encapsulation_seed: "bb1789df1a658fad0566409a0f36f7afa5c37569566312f861129926d51ab3b05de0e3647051c46e5fff67b76515334e21c1565de3a175d8bbb425c2d910abba",
        signing_public: "750ae08cbf800f66831ebfbeb6d6115d0896fa139e9433d9d5eff8fed4ad0bd1",
        signing_secret: "34a7a34018d19c9638a078f1693d14a52c5cf223c53465b42904ccdc1d8b2376",
        encapsulation_public: "35919398ea83cbe533056b055ec3e820ad9c2a1717ee2796c51f1294b5720da6",
        encapsulation_secret: "4a8e15aed82e92c7fed78782ae78152996599da650563633f55f5335cf0825a9",
    },
];

/// The phrase the text-handling cases below start from.
const PHRASE: &str = "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length";
const PHRASE_SIGNING_PUBLIC: &str =
    "2167247cc13bb85f1bdb333df9247837de7428846580649738549a86d6c8e165";

fn unhex(hex: &str) -> Vec<u8> {
    hex.as_bytes()
        .chunks(2)
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

fn fingerprint(bytes: &[u8]) -> String {
    encode_lower_hex(&sha256_bytes(bytes))
}

fn entropy_of(vector: &Vector) -> [u8; SEED_PHRASE_ENTROPY_BYTES] {
    unhex(vector.entropy).try_into().unwrap()
}

/// Rewrites ASCII lowercase letters onto the alphabet starting at `base`.
fn shift_letters(text: &str, base: u32) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_lowercase() {
                char::from_u32(base + (u32::from(c) - u32::from('a'))).unwrap()
            } else {
                c
            }
        })
        .collect()
}

fn replace_first_word(phrase: &str, word: &str) -> String {
    let (_, rest) = phrase.split_once(' ').unwrap();
    format!("{word} {rest}")
}

#[test]
fn entropy_encodes_to_the_reference_phrases() {
    for vector in VECTORS {
        let phrase = seed_phrase_from_entropy(&unhex(vector.entropy)).unwrap();
        assert_eq!(phrase.as_str(), vector.phrase);
        assert_eq!(phrase.split(' ').count(), SEED_PHRASE_WORDS);
    }
}

#[test]
fn entropy_must_be_exactly_32_bytes() {
    // 16, 20, 24, and 28 bytes are valid BIP-39 strengths this suite refuses.
    for length in [0usize, 16, 20, 24, 28, 31, 33, 64] {
        let err = seed_phrase_from_entropy(&vec![0xabu8; length]).unwrap_err();
        assert_eq!(
            err,
            CoreError::InvalidArgument("identity seed phrase entropy must be 32 bytes".to_owned()),
            "length {length}"
        );
    }
}

#[test]
fn reference_phrases_decode_to_their_entropy() {
    for vector in VECTORS {
        let read = read_seed_phrase(vector.phrase).unwrap();
        assert_eq!(read.normalized.as_str(), vector.phrase);
        assert_eq!(*read.entropy, entropy_of(vector));
    }
}

#[test]
fn seeds_follow_the_hkdf_sha256_derivation_suite() {
    for vector in VECTORS {
        let seeds = derive_identity_seeds(&entropy_of(vector)).unwrap();
        assert_eq!(
            encode_lower_hex(seeds.signing.as_slice()),
            vector.signing_seed
        );
        assert_eq!(
            encode_lower_hex(seeds.encapsulation.as_slice()),
            vector.encapsulation_seed
        );
    }
}

#[test]
fn recovery_phrases_keep_deriving_the_same_identity_keys() {
    for vector in VECTORS {
        let read = read_seed_phrase(vector.phrase).unwrap();
        let key_pairs = derive_identity_key_pairs(&read.entropy).unwrap();
        assert_eq!(
            fingerprint(&key_pairs.signing_public_key),
            vector.signing_public
        );
        assert_eq!(
            fingerprint(&key_pairs.signing_secret_key),
            vector.signing_secret
        );
        assert_eq!(
            fingerprint(&key_pairs.encapsulation_public_key),
            vector.encapsulation_public
        );
        assert_eq!(
            fingerprint(&key_pairs.encapsulation_secret_key),
            vector.encapsulation_secret
        );
    }
}

#[test]
fn key_pairs_are_the_pqc_keys_of_the_derived_seeds() {
    let vector = &VECTORS[8];
    let key_pairs = derive_identity_key_pairs(&entropy_of(vector)).unwrap();
    let (signing_public, signing_secret) =
        crate::pqc::ml_dsa87_keygen(&unhex(vector.signing_seed)).unwrap();
    let (encapsulation_public, encapsulation_secret) =
        crate::pqc::ml_kem1024_keygen(&unhex(vector.encapsulation_seed)).unwrap();
    assert_eq!(key_pairs.signing_public_key, signing_public);
    assert_eq!(*key_pairs.signing_secret_key, signing_secret);
    assert_eq!(key_pairs.encapsulation_public_key, encapsulation_public);
    assert_eq!(*key_pairs.encapsulation_secret_key, encapsulation_secret);
}

#[test]
fn reading_tolerates_case_and_ecmascript_whitespace() {
    let words: Vec<&str> = PHRASE.split(' ').collect();
    let odd_whitespace = format!(
        "\t{}\n{}\r\n{}\u{feff}{}\u{b}{}\u{c}{}\u{2029} ",
        words[..4].join("\u{a0}"),
        words[4..8].join("\u{3000}"),
        words[8..12].join("\u{2028}"),
        words[12..16].join("\u{2003}\u{1680}"),
        words[16..20].join("\u{202f}"),
        words[20..].join("\u{205f}"),
    );
    for typed in [PHRASE.to_owned(), PHRASE.to_uppercase(), odd_whitespace] {
        assert_eq!(normalize_seed_phrase(&typed).as_str(), PHRASE);
        let read = read_seed_phrase(&typed).unwrap();
        assert_eq!(read.normalized.as_str(), PHRASE);
        assert_eq!(*read.entropy, entropy_of(&VECTORS[4]));
    }
}

#[test]
fn reading_matches_words_after_nfkd_and_keeps_the_typed_letters() {
    let fullwidth_words: Vec<String> = PHRASE
        .split(' ')
        .map(|word| shift_letters(word, 0xff41))
        .collect();
    let fullwidth = fullwidth_words.join(" ");
    let cases = [
        // Fullwidth letters separated by ideographic spaces, as an IME types.
        (fullwidth_words.join("\u{3000}"), fullwidth.clone()),
        // Fullwidth capitals lowercase to fullwidth small letters.
        (shift_letters(PHRASE, 0xff21), fullwidth),
        // Circled capitals lowercase to circled small letters.
        (
            replace_first_word(PHRASE, &shift_letters("hamster", 0x24b6)),
            replace_first_word(PHRASE, &shift_letters("hamster", 0x24d0)),
        ),
        // Mathematical bold small letters have no case mapping.
        (
            replace_first_word(PHRASE, &shift_letters("hamster", 0x1d41a)),
            replace_first_word(PHRASE, &shift_letters("hamster", 0x1d41a)),
        ),
        // The Kelvin sign lowercases to an ASCII `k`.
        (PHRASE.replacen('k', "\u{212a}", 1), PHRASE.to_owned()),
        // A long s folds to `s` under NFKD and stays as typed.
        (
            PHRASE.replacen('s', "\u{17f}", 1),
            PHRASE.replacen('s', "\u{17f}", 1),
        ),
    ];
    for (typed, normalized) in cases {
        assert_eq!(
            normalize_seed_phrase(&typed).as_str(),
            normalized,
            "{typed}"
        );
        let read = read_seed_phrase(&typed).unwrap();
        assert_eq!(read.normalized.as_str(), normalized, "{typed}");
        assert_eq!(*read.entropy, entropy_of(&VECTORS[4]), "{typed}");
        let key_pairs = derive_identity_key_pairs(&read.entropy).unwrap();
        assert_eq!(
            fingerprint(&key_pairs.signing_public_key),
            PHRASE_SIGNING_PUBLIC
        );
    }
}

#[test]
fn reading_refuses_a_wrong_word_count() {
    let words: Vec<&str> = PHRASE.split(' ').collect();
    for refused in [
        String::new(),
        " \n\t ".to_owned(),
        words[..23].join(" "),
        format!("{PHRASE} hamster"),
        // A valid 12-word BIP-39 reference phrase.
        "legal winner thank year wave sausage worth useful legal winner thank yellow".to_owned(),
        // U+0085 is Unicode whitespace but not ECMAScript whitespace.
        words.join("\u{85}"),
        // U+00A8 holds a space only after NFKD, which does not split words.
        PHRASE.replacen(' ', "\u{a8}", 1),
    ] {
        assert_eq!(
            read_seed_phrase(&refused).unwrap_err(),
            SeedPhraseError::WrongWordCount,
            "{refused:?}"
        );
    }
}

#[test]
fn reading_refuses_unknown_words() {
    for refused in [
        PHRASE.replacen("length", "bitcoin", 1),
        // A unique prefix is not the word.
        replace_first_word(PHRASE, "hams"),
        replace_first_word(PHRASE, "hamsterabandon"),
        replace_first_word(PHRASE, "hamster\u{85}"),
        replace_first_word(PHRASE, "hamster\u{200b}"),
        replace_first_word(PHRASE, "ham\u{a8}ster"),
        replace_first_word(PHRASE, "hamster\u{fffd}"),
        // Mathematical bold capitals fold to ASCII capitals, not to words.
        replace_first_word(PHRASE, &shift_letters("hamster", 0x1d400)),
        // U+0130 lowercases to `i` followed by a combining dot.
        PHRASE.replacen('i', "\u{130}", 1),
        PHRASE.replacen('a', "a\u{301}", 1),
        PHRASE.replacen('a', "\u{e1}", 1),
    ] {
        assert_eq!(
            read_seed_phrase(&refused).unwrap_err(),
            SeedPhraseError::UnknownWord,
            "{refused:?}"
        );
    }
}

#[test]
fn reading_refuses_a_wrong_checksum() {
    let words: Vec<&str> = PHRASE.split(' ').collect();
    let mut swapped = words.clone();
    swapped.swap(0, 1);
    for refused in [
        ["abandon"; SEED_PHRASE_WORDS].join(" "),
        swapped.join(" "),
        PHRASE.replacen("length", "lens", 1),
        // The reference phrase of another entropy with its last word changed.
        VECTORS[3].phrase.replacen("vote", "zoo", 1),
    ] {
        assert_eq!(
            read_seed_phrase(&refused).unwrap_err(),
            SeedPhraseError::InvalidChecksum,
            "{refused:?}"
        );
    }
}

#[test]
fn normalizing_does_not_validate() {
    assert_eq!(normalize_seed_phrase("").as_str(), "");
    assert_eq!(normalize_seed_phrase(" \u{feff}\n ").as_str(), "");
    assert_eq!(
        normalize_seed_phrase("  Not\u{3000}A\t\tPHRASE\u{85}x ").as_str(),
        "not a phrase\u{85}x"
    );
    // The dotted capital I lowercases to two code points, as in ECMAScript.
    assert_eq!(
        normalize_seed_phrase("D\u{130}AGRAM").as_str(),
        "di\u{307}agram"
    );
}

#[test]
fn secret_holders_do_not_print_their_contents() {
    let read = read_seed_phrase(PHRASE).unwrap();
    let seeds = derive_identity_seeds(&read.entropy).unwrap();
    let key_pairs = derive_identity_key_pairs(&read.entropy).unwrap();
    assert_eq!(format!("{read:?}"), "SeedPhrase { .. }");
    assert_eq!(format!("{seeds:?}"), "IdentitySeeds { .. }");
    assert_eq!(format!("{key_pairs:?}"), "IdentityKeyPairs { .. }");
}
