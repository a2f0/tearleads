import { expect, test } from "bun:test";
import {
  countRustNonWireValueParams,
  isRustNonWireValueCheckedFile,
} from "../rustValueParamScan";
import {
  baselinePath,
  createFixtureSuite,
  emptyBaseline,
} from "./fixture.testUtils";

const setup = createFixtureSuite();
const syncFile =
  "packages/core/crates/tearleads-engine/src/sync/crawl/checked.rs";
const wireFile =
  "packages/core/crates/tearleads-engine/src/sync/crawl/checked_wire.rs";
const testFile =
  "packages/core/crates/tearleads-engine/src/sync/crawl/checked_tests.rs";
const otherCrateFile =
  "packages/core/crates/tearleads-core/src/keying/checked.rs";

test.each([
  [syncFile, true],
  ["packages/core/crates/tearleads-engine/src/admin/roster.rs", true],
  [
    "packages/core/crates/tearleads-engine/src/admin/policy_journal_codec.rs",
    true,
  ],
  [wireFile, false],
  ["packages/core/crates/tearleads-engine/src/admin/wire.rs", false],
  ["packages/core/crates/tearleads-engine/src/admin/http.rs", false],
  ["packages/core/crates/tearleads-engine/src/admin/root_parse.rs", false],
  [
    "packages/core/crates/tearleads-engine/src/sync/attachments/wire_parse.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/attachments/wire_http.rs",
    false,
  ],
  ["packages/core/crates/tearleads-engine/src/sync/steps/step_http.rs", false],
  [
    "packages/core/crates/tearleads-engine/src/sync/steps/step_http_blocking.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/transport/http_send.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/transport/json_body.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/transport/ws_codec.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/transport/ws_codec_parse.rs",
    false,
  ],
  [
    "packages/core/crates/tearleads-engine/src/sync/transport/signed_reads.rs",
    true,
  ],
  ["packages/core/crates/tearleads-engine/src/auth/register.rs", false],
  [otherCrateFile, false],
])("isRustNonWireValueCheckedFile(%s) === %s", (filePath, expected) => {
  expect(isRustNonWireValueCheckedFile(filePath)).toBe(expected);
});

test.each([
  [
    "basic, lifetimes, mut, qualified paths, slices, and Option wrappers",
    [
      "fn f1(a: &Value, b: &'a Value, c: &mut Value, d: &'a mut serde_json::Value) {}",
      "fn f2(e: &::serde_json::value::Value, f: Option<&Value>, g: &[Value], h: &'a mut [serde_json::Value]) {}",
      "fn f3(i: &[&Value], cb: impl Fn(&Value) -> bool) {}",
    ].join("\n"),
    10,
  ],
  [
    "ignores return types, owned Value, struct fields, fn pointers, closures, and other types",
    [
      "type Cb = fn(&Value) -> bool;",
      "struct Ctx<'a> { v: &'a Value, s: &'a [Value] }",
      "fn f1(v: Value, m: &mutValue, other: &crate::Value, alias: &ValueAlias) -> &Value { todo!() }",
      "fn f2() -> &[Value] { let _ = |v: &Value| v; todo!() }",
    ].join("\n"),
    0,
  ],
  [
    "handles generics with Fn arrows, nested brackets, comments, and literals",
    [
      "// fn commented(v: &Value) {}",
      "/* /* nested */ fn block_commented(v: &Value) {} */",
      'const S: &str = r#"fn in_string(v: &Value) {}"#;',
      "fn generic<'a, F: Fn(usize) -> usize, const N: usize>(",
      "    // v: &Value",
      "    real: &'a Value,",
      "    arr: [u8; { 1 + 1 }],",
      ") -> &'a Value { let _ = (f, real, arr); todo!() }",
    ].join("\n"),
    1,
  ],
  [
    "skips #[cfg(test)] items, inline modules, params, and #![cfg(test)] blocks while keeping non-test cfgs",
    [
      "struct HasTestField {",
      "    #[cfg(test)]",
      "    debug_map: HashMap<String, Value>,",
      "    real: usize,",
      "}",
      "#[cfg(test)]",
      "pub(crate) fn helper<A, B>(v: &Value) where A: Clone, B: Copy {}",
      "#[cfg(all(test, unix))]",
      "#[allow(dead_code)]",
      "mod inline_tests {",
      "    fn inside_mod(v: &Value) {}",
      "}",
      "mod inner_cfg_mod {",
      "    #![cfg(test)]",
      "    fn inside_inner(v: &Value) {}",
      "}",
      "fn partial(#[cfg(test)] ignored: &Value, kept: &Value) {}",
      "#[cfg(not(test))]",
      "fn non_test_only(v: &Value) {}",
      '#[cfg(any(test, feature = "extra"))]',
      "fn feature_or_test(v: &Value) {}",
      "#[cfg_attr(test, allow(dead_code))]",
      "fn cfg_attr_prod(v: &Value) {}",
    ].join("\n"),
    4,
  ],
  [
    "skips entire file after top-level #![cfg(test)]",
    "#![cfg(test)]\nfn test_only(v: &Value) {}\n",
    0,
  ],
])("countRustNonWireValueParams: %s", (_label, source, expected) => {
  expect(countRustNonWireValueParams(source)).toBe(expected);
});

test("rustNonWireValueParams ratchets downward in full, staged, and range scans", () => {
  const repo = setup();
  // Wire boundary, test, and other-crate files are never flagged.
  repo.write(wireFile, "pub fn parse(v: &Value) {}\n");
  repo.write(testFile, "fn helper(v: &Value) {}\n");
  repo.write(otherCrateFile, "pub fn core_fn(v: &Value) {}\n");
  repo.write(syncFile, "pub fn clean(id: &str) {}\n");
  repo.git("add", ".");
  expect(repo.scan().code).toBe(0);
  const cleanCommit = repo.commit();

  // Introducing a new non-wire &Value parameter fails full and staged scans.
  repo.write(syncFile, "pub fn verify(a: &Value, b: &[Value]) {}\n");
  repo.git("add", syncFile);
  for (const args of [[], ["--staged"]]) {
    expect(repo.scan(...args)).toMatchObject({
      code: 1,
      output: expect.stringContaining(
        `${syncFile}: rustNonWireValueParams count is 2 but baseline allows 0`,
      ),
    });
  }

  // Exact baseline passes; growing past baseline fails.
  repo.baseline({
    ...emptyBaseline,
    rustNonWireValueParams: { [syncFile]: 2 },
  });
  repo.git("add", baselinePath);
  expect(repo.scan("--staged").code).toBe(0);
  const baseAtTwo = repo.commit();

  repo.write(
    syncFile,
    "pub fn verify(a: &Value, b: &[Value], c: Option<&Value>) {}\n",
  );
  repo.git("add", syncFile);
  expect(repo.scan("--staged")).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      `${syncFile}: rustNonWireValueParams count is 3 but baseline allows 2`,
    ),
  });

  // Lowering without updating the baseline fails in --staged and --range.
  repo.write(syncFile, "pub fn verify(a: &Value) {}\n");
  repo.git("add", syncFile);
  expect(repo.scan("--staged")).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      `${syncFile}: rustNonWireValueParams allowance is stale: current count is 1 but baseline allows 2; reduce or remove it`,
    ),
  });
  const loweredWithoutBaseline = repo.commit();
  expect(
    repo.scan("--range", `${baseAtTwo}..${loweredWithoutBaseline}`),
  ).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      "rustNonWireValueParams allowance is stale",
    ),
  });

  // Deleting a baselined file without removing its entry fails.
  repo.git("rm", "-q", syncFile);
  expect(repo.scan("--staged")).toMatchObject({
    code: 1,
    output: expect.stringContaining(
      `${syncFile}: rustNonWireValueParams baseline refers to a missing file; remove it`,
    ),
  });

  // Baselining a wire boundary, test, or out-of-scope file is rejected.
  repo.baseline({
    ...emptyBaseline,
    rustNonWireValueParams: {
      [wireFile]: 1,
      [testFile]: 1,
      [otherCrateFile]: 1,
    },
  });
  repo.git("add", baselinePath);
  const excludedResult = repo.scan();
  expect(excludedResult.code).toBe(1);
  for (const path of [wireFile, testFile, otherCrateFile]) {
    expect(excludedResult.output).toContain(
      `${path}: baseline refers to an excluded file; remove the unused allowance`,
    );
  }
  expect(repo.scan("--range", `${cleanCommit}..${baseAtTwo}`).code).toBe(0);
});
