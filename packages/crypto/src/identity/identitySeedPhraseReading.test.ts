import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createIdentitySeedPhraseFromEntropy,
  generateIdentityKeyPairsFromSeedPhrase,
  normalizeIdentitySeedPhrase,
  validateIdentitySeedPhrase,
} from "./identitySeedPhrase";

// How a typed phrase is read, captured from main at e2cd2f1a9 where
// @scure/bip39 2.4.0 read it: lowercased, split on ECMAScript whitespace, and
// matched against the wordlist after NFKD. A phrase that recovered an identity
// there must recover the same identity here, and the normalized phrase a
// client stored must stay byte-identical.

const PHRASE =
  "hamster diagram private dutch cause delay private meat slide toddler razor book happy fancy gospel tennis maple dilemma loan word shrug inflict delay length";
const SIGNING_PUBLIC =
  "2167247cc13bb85f1bdb333df9247837de7428846580649738549a86d6c8e165";
const WORDS = PHRASE.split(" ");
const WRONG_COUNT = "Identity seed phrase must contain 24 words.";
const NOT_VALID = "Identity seed phrase is not a valid BIP39 phrase.";

function shiftLetters(text: string, base: number): string {
  return text.replace(/[a-z]/g, (letter) =>
    String.fromCodePoint(base + letter.charCodeAt(0) - 0x61),
  );
}

function withFirstWord(word: string): string {
  return [word, ...WORDS.slice(1)].join(" ");
}

function fingerprint(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

// The 256-bit entropies of the BIP-39 reference vectors.
const referenceVectors = [
  {
    entropy: "7f".repeat(32),
    seedPhrase:
      "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
    signingPublic:
      "c5c5a029bce009745e41abec283c316011107d3f1e48a985de935d05cf2de813",
    encapsulationPublic:
      "d8a14599d69a47eb51d04bb82eaed0021f920c00b4bd0204be679947666578e5",
  },
  {
    entropy: "80".repeat(32),
    seedPhrase:
      "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless",
    signingPublic:
      "3bb1df74abd5a5b79709a963ee72302311840581f4ca9912aed7c6f6736c89d2",
    encapsulationPublic:
      "173798093bd8f2f1355e3080ecf5a1bc4422234002ac149d855a2ba087543e35",
  },
  {
    entropy: "68a79eaca2324873eacc50cb9c6eca8cc68ea5d936f98787c60c7ebc74e6ce7c",
    seedPhrase: PHRASE,
    signingPublic: SIGNING_PUBLIC,
    encapsulationPublic:
      "2fd8eee833677cb1da279a527a2fde1d88ec217ddc753c14bb1bd0d9f3b1969f",
  },
  {
    entropy: "9f6a2878b2520799a44ef18bc7df394e7061a224d2c33cd015b157d746869863",
    seedPhrase:
      "panda eyebrow bullet gorilla call smoke muffin taste mesh discover soft ostrich alcohol speed nation flash devote level hobby quick inner drive ghost inside",
    signingPublic:
      "f60f0a130ae706386b7686c1ce6b2be895e24feacacba39d2b0fb0ed4582d412",
    encapsulationPublic:
      "9722278e4c26013ce1ae1584521c977ebe2c1023ae2edfd9c1eb42f114f46429",
  },
  {
    entropy: "066dca1a2bb7e8a1db2832148ce9933eea0f3ac9548d793112d9a95c9407efad",
    seedPhrase:
      "all hour make first leader extend hole alien behind guard gospel lava path output census museum junior mass reopen famous sing advance salt reform",
    signingPublic:
      "a0ed49fdf34cbdbd296fc30cd4c71a9861d3615d4e932fd7c770f29118c80ce4",
    encapsulationPublic:
      "bb32126eaa918eeceecdd14e5c0f64d083fa230ee7535fe9bae10e15af0dd08d",
  },
  {
    entropy: "f585c11aec520db57dd353c69554b21a89b20fb0650966fa0a9d6f74fd989d8f",
    seedPhrase:
      "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold",
    signingPublic:
      "82ec743f2964f7fca43b707c765ae99b885f65394e9f131e0f3545af82effa3f",
    encapsulationPublic:
      "e79f2ba82ac433c062134e5891accec339963da2a4a00d9545e6c403526cdd13",
  },
];

test.each(referenceVectors)(
  "BIP-39 reference entropy $entropy keeps its phrase and identity",
  (vector) => {
    const entropy = Uint8Array.from(Buffer.from(vector.entropy, "hex"));
    expect(createIdentitySeedPhraseFromEntropy(entropy)).toBe(
      vector.seedPhrase,
    );
    expect(validateIdentitySeedPhrase(vector.seedPhrase)).toBe(true);
    const derived = generateIdentityKeyPairsFromSeedPhrase(vector.seedPhrase);
    expect(derived.seedPhrase).toBe(vector.seedPhrase);
    expect(fingerprint(derived.signingKeyPair.signingPublicKey)).toBe(
      vector.signingPublic,
    );
    expect(fingerprint(derived.encapsulationKeyPair.publicKey)).toBe(
      vector.encapsulationPublic,
    );
  },
);

const fullwidth = WORDS.map((word) => shiftLetters(word, 0xff41));

// Each typed phrase recovers the identity above; `normalized` is the phrase a
// client stores, which keeps the letters as typed.
const accepted = [
  { name: "uppercase", typed: PHRASE.toUpperCase(), normalized: PHRASE },
  {
    name: "ECMAScript whitespace of every kind",
    typed: `\t${WORDS.slice(0, 4).join(" ")}\n${WORDS.slice(4, 8).join("　")}\r\n${WORDS.slice(8, 12).join(" ")}﻿${WORDS.slice(12, 16).join("  ")}\u000b${WORDS.slice(16, 20).join(" ")}\u000c${WORDS.slice(20).join(" ")}  `,
    normalized: PHRASE,
  },
  {
    name: "fullwidth letters and ideographic spaces",
    typed: fullwidth.join("　"),
    normalized: fullwidth.join(" "),
  },
  {
    name: "fullwidth capitals",
    typed: WORDS.map((word) => shiftLetters(word, 0xff21)).join(" "),
    normalized: fullwidth.join(" "),
  },
  {
    name: "circled capitals",
    typed: withFirstWord(shiftLetters("hamster", 0x24b6)),
    normalized: withFirstWord(shiftLetters("hamster", 0x24d0)),
  },
  {
    name: "mathematical bold small letters",
    typed: withFirstWord(shiftLetters("hamster", 0x1d41a)),
    normalized: withFirstWord(shiftLetters("hamster", 0x1d41a)),
  },
  {
    name: "the Kelvin sign",
    typed: PHRASE.replace("k", "K"),
    normalized: PHRASE,
  },
  {
    name: "a long s",
    typed: PHRASE.replace("s", "ſ"),
    normalized: PHRASE.replace("s", "ſ"),
  },
];

test.each(accepted)("reads a phrase typed with $name", (entry) => {
  expect(validateIdentitySeedPhrase(entry.typed)).toBe(true);
  expect(normalizeIdentitySeedPhrase(entry.typed)).toBe(entry.normalized);
  const derived = generateIdentityKeyPairsFromSeedPhrase(entry.typed);
  expect(derived.seedPhrase).toBe(entry.normalized);
  expect(fingerprint(derived.signingKeyPair.signingPublicKey)).toBe(
    SIGNING_PUBLIC,
  );
});

const refused = [
  { name: "no words", typed: "", error: WRONG_COUNT },
  { name: "only whitespace", typed: " \n\t ", error: WRONG_COUNT },
  {
    name: "23 words",
    typed: WORDS.slice(0, 23).join(" "),
    error: WRONG_COUNT,
  },
  { name: "25 words", typed: `${PHRASE} hamster`, error: WRONG_COUNT },
  {
    name: "a valid 12-word phrase",
    typed:
      "legal winner thank year wave sausage worth useful legal winner thank yellow",
    error: WRONG_COUNT,
  },
  {
    name: "words joined by U+0085, which is not ECMAScript whitespace",
    typed: WORDS.join("\u0085"),
    error: WRONG_COUNT,
  },
  {
    name: "words joined by U+00A8, which holds a space only after NFKD",
    typed: PHRASE.replace(" ", "¨"),
    error: WRONG_COUNT,
  },
  {
    name: "a word outside the wordlist",
    typed: PHRASE.replace("length", "bitcoin"),
    error: NOT_VALID,
  },
  { name: "a word's prefix", typed: withFirstWord("hams"), error: NOT_VALID },
  {
    name: "a zero-width space in a word",
    typed: withFirstWord("hamster​"),
    error: NOT_VALID,
  },
  {
    name: "U+00A8 inside a word",
    typed: withFirstWord("ham¨ster"),
    error: NOT_VALID,
  },
  {
    name: "mathematical bold capitals, which have no lowercase",
    typed: withFirstWord(shiftLetters("hamster", 0x1d400)),
    error: NOT_VALID,
  },
  {
    name: "a dotted capital I",
    typed: PHRASE.replace("i", "İ"),
    error: NOT_VALID,
  },
  {
    name: "an accented letter",
    typed: PHRASE.replace("a", "á"),
    error: NOT_VALID,
  },
  {
    name: "a lone surrogate",
    typed: withFirstWord("hamster\ud800"),
    error: NOT_VALID,
  },
  {
    name: "two words swapped",
    typed: [WORDS[1], WORDS[0], ...WORDS.slice(2)].join(" "),
    error: NOT_VALID,
  },
  {
    name: "24 known words with a wrong checksum",
    typed: Array.from({ length: 24 }, () => "abandon").join(" "),
    error: NOT_VALID,
  },
];

test.each(refused)("refuses $name", (entry) => {
  expect(validateIdentitySeedPhrase(entry.typed)).toBe(false);
  expect(() => generateIdentityKeyPairsFromSeedPhrase(entry.typed)).toThrow(
    new Error(entry.error),
  );
});

test("normalizing does not validate and lowercases as toLowerCase does", () => {
  expect(normalizeIdentitySeedPhrase("  Not　A\t\tPHRASE\u0085x ")).toBe(
    "not a phrase\u0085x",
  );
  expect(normalizeIdentitySeedPhrase("DİAGRAM ΣΣ")).toBe(
    "DİAGRAM ΣΣ".toLowerCase(),
  );
  // A lone surrogate cannot cross the UTF-8 boundary to the core.
  expect(normalizeIdentitySeedPhrase("Zoo\ud800")).toBe("zoo�");
});
