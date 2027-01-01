import { expect, test } from "bun:test";
import {
  cfgTestModuleStems,
  countRustNonWireValueParams,
  isRustNonWireValueCheckedFile,
} from "../rustValueParamScan";
import {
  baselinePath,
  createFixtureSuite,
  emptyBaseline,
} from "./fixture.testUtils";

const setup = createFixtureSuite();
const engineSrc = "packages/core/crates/tearleads-engine/src/";
const syncFile = `${engineSrc}sync/crawl/checked.rs`;
const wireFile = `${engineSrc}sync/crawl/checked_wire.rs`;
const testFile = `${engineSrc}sync/crawl/checked_tests.rs`;
const otherCrateFile =
  "packages/core/crates/tearleads-core/src/keying/checked.rs";

test("isRustNonWireValueCheckedFile scopes non-wire sync/admin engine modules", () => {
  const checked = [
    syncFile,
    ...[
      "admin/roster.rs",
      "admin/policy_journal_codec.rs",
      "sync/transport/signed_reads.rs",
    ].map((rel) => `${engineSrc}${rel}`),
  ];
  const exempt = [
    wireFile,
    otherCrateFile,
    ...[
      "admin/wire.rs",
      "admin/root/root_http.rs",
      "sync/transport/http.rs",
      "admin/root_parse.rs",
      "sync/attachments/wire_parse.rs",
      "sync/attachments/wire_http.rs",
      "sync/steps/step_http.rs",
      "sync/steps/step_http_blocking.rs",
      "sync/transport/http_send.rs",
      "sync/transport/json_body.rs",
      "sync/transport/ws_codec.rs",
      "sync/transport/ws_codec_parse.rs",
      "auth/register.rs",
    ].map((rel) => `${engineSrc}${rel}`),
  ];
  expect(checked.every(isRustNonWireValueCheckedFile)).toBe(true);
  expect(exempt.some(isRustNonWireValueCheckedFile)).toBe(false);
});

test.each([
  [
    "basic, lifetimes, mut, qualified paths, slices, and Option wrappers",
    `fn f1(a: &Value, b: &'a Value, c: &mut Value, d: &'a mut serde_json::Value) {}
fn f2(e: &::serde_json::value::Value, f: Option<&Value>, g: &[Value], h: &'a mut [serde_json::Value]) {}
fn f3(i: &[&Value], cb: impl Fn(&Value) -> bool) {}`,
    10,
  ],
  [
    "ignores return types, owned Value, struct fields, fn pointers, closures, and other types",
    `type Cb = fn(&Value) -> bool;
struct Ctx<'a> { v: &'a Value, s: &'a [Value] }
fn f1(v: Value, m: &mutValue, other: &crate::Value, alias: &ValueAlias) -> &Value { todo!() }
fn f2() -> &[Value] { let _ = |v: &Value| v; todo!() }`,
    0,
  ],
  [
    "handles generics with Fn arrows, nested brackets, comments, and literals",
    `// fn commented(v: &Value) {}
/* /* nested */ fn block_commented(v: &Value) {} */
const S: &str = r#"fn in_string(v: &Value) {}"#;
fn generic<'a, F: Fn(usize) -> usize, const N: usize>(
    // v: &Value
    real: &'a Value,
    arr: [u8; { 1 + 1 }],
) -> &'a Value { let _ = (f, real, arr); todo!() }`,
    1,
  ],
  [
    "skips #[cfg(test)] items, inline modules, params, and #![cfg(test)] blocks while keeping non-test cfgs",
    `struct HasTestField {
    #[cfg(test)]
    debug_map: HashMap<String, Value>,
    real: usize,
}
#[cfg(test)]
pub(crate) fn helper<A, B>(v: &Value) where A: Clone, B: Copy {}
#[cfg(all(test, unix))]
#[allow(dead_code)]
mod inline_tests {
    fn inside_mod(v: &Value) {}
}
mod inner_cfg_mod {
    #![cfg(test)]
    fn inside_inner(v: &Value) {}
}
fn partial(#[cfg(test)] ignored: &Value, kept: &Value) {}
#[cfg(not(test))]
fn non_test_only(v: &Value) {}
#[cfg(any(test, feature = "extra"))]
fn feature_or_test(v: &Value) {}
#[cfg_attr(test, allow(dead_code))]
fn cfg_attr_prod(v: &Value) {}`,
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

function expectFailure(
  result: { readonly code: number | null; readonly output: string },
  fragment: string,
) {
  expect(result.code).toBe(1);
  expect(result.output).toContain(fragment);
}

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

  const stage = (path: string, content: string) => {
    repo.write(path, content);
    repo.git("add", path);
  };
  const setBaseline = (entries: Readonly<Record<string, number>>) => {
    repo.baseline({ ...emptyBaseline, rustNonWireValueParams: entries });
    repo.git("add", baselinePath);
  };

  // Introducing a new non-wire &Value parameter fails full and staged scans.
  stage(syncFile, "pub fn verify(a: &Value, b: &[Value]) {}\n");
  for (const args of [[], ["--staged"]]) {
    expectFailure(
      repo.scan(...args),
      `${syncFile}: rustNonWireValueParams count is 2 but baseline allows 0`,
    );
  }

  // Exact baseline passes; growing past baseline fails.
  setBaseline({ [syncFile]: 2 });
  expect(repo.scan("--staged").code).toBe(0);
  const baseAtTwo = repo.commit();

  stage(
    syncFile,
    "pub fn verify(a: &Value, b: &[Value], c: Option<&Value>) {}\n",
  );
  expectFailure(
    repo.scan("--staged"),
    `${syncFile}: rustNonWireValueParams count is 3 but baseline allows 2`,
  );

  // Lowering without updating the baseline fails in --staged and --range.
  stage(syncFile, "pub fn verify(a: &Value) {}\n");
  expectFailure(
    repo.scan("--staged"),
    `${syncFile}: rustNonWireValueParams allowance is stale: current count is 1 but baseline allows 2; reduce or remove it`,
  );
  const loweredWithoutBaseline = repo.commit();
  expectFailure(
    repo.scan("--range", `${baseAtTwo}..${loweredWithoutBaseline}`),
    "rustNonWireValueParams allowance is stale",
  );

  // Deleting a baselined file without removing its entry fails.
  repo.git("rm", "-q", syncFile);
  expectFailure(
    repo.scan("--staged"),
    `${syncFile}: rustNonWireValueParams baseline refers to a missing file; remove it`,
  );

  // Baselining a wire boundary, test, or out-of-scope file is rejected.
  setBaseline({ [wireFile]: 1, [testFile]: 1, [otherCrateFile]: 1 });
  const excludedResult = repo.scan();
  for (const path of [wireFile, testFile, otherCrateFile]) {
    expectFailure(
      excludedResult,
      `${path}: baseline refers to an excluded file; remove the unused allowance`,
    );
  }
  expect(repo.scan("--range", `${cleanCommit}..${baseAtTwo}`).code).toBe(0);
});

test("cfgTestModuleStems parses top-level external #[cfg(test)] mod declarations", () => {
  const modSource = `pub mod prod;
#[cfg(test)]
pub(in crate::sync) mod helper_world;
#[cfg(all(test, unix))]
#[allow(dead_code)]
mod helper_unix;
#[cfg(test)]
mod inline_only { fn f() {} }
mod nested {
    #[cfg(test)]
    mod not_sibling;
}`;
  expect([...cfgTestModuleStems(modSource)].sort()).toEqual([
    "helper_unix",
    "helper_world",
  ]);
});

test("#[cfg(test)] mod declarations exempt sibling files and recheck when toggled", () => {
  const repo = setup();
  const modFile = "packages/core/crates/tearleads-engine/src/sync/crawl/mod.rs";
  const helperFile =
    "packages/core/crates/tearleads-engine/src/sync/crawl/helper_world.rs";
  repo.write(modFile, "#[cfg(test)]\npub(in crate::sync) mod helper_world;\n");
  repo.write(helperFile, "pub fn seed(v: &Value) {}\n");
  repo.git("add", ".");
  expect(repo.scan().code).toBe(0);
  const gatedCommit = repo.commit();

  // Baselining a #[cfg(test)]-gated module is rejected as excluded.
  repo.baseline({
    ...emptyBaseline,
    rustNonWireValueParams: { [helperFile]: 1 },
  });
  repo.git("add", baselinePath);
  expectFailure(
    repo.scan(),
    `${helperFile}: baseline refers to an excluded file`,
  );
  repo.baseline(emptyBaseline);
  repo.git("add", baselinePath);

  // Removing #[cfg(test)] from mod.rs immediately checks unchanged helper_world.rs.
  repo.write(modFile, "pub(in crate::sync) mod helper_world;\n");
  repo.git("add", modFile);
  expectFailure(
    repo.scan("--staged"),
    `${helperFile}: rustNonWireValueParams count is 1 but baseline allows 0`,
  );
  const ungatedCommit = repo.commit();
  expectFailure(
    repo.scan("--range", `${gatedCommit}..${ungatedCommit}`),
    `${helperFile}: rustNonWireValueParams count is 1 but baseline allows 0`,
  );
});
