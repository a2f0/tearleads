import { describe, expect, it } from "bun:test";
import {
  classifyCrateGroup,
  DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
  DEFAULT_WASM_GZIP_BUDGET_BYTES,
  demangleSymbolName,
  diffWasmSizeReports,
  inspectWasmBinary,
} from "./wasmBinaryInspect";
import { encodeVarUint32 } from "./wasmSectionReader";
import { parseProfileWasmArgs } from "./wasmSizeCliArgs";
import {
  formatWasmSizeTextReport,
  parseWasmBaselineReport,
} from "./wasmSizeReportFormat";

function encodeString(value: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(value));
  return [...encodeVarUint32(bytes.length), ...bytes];
}

function encodeSection(id: number, payload: readonly number[]): number[] {
  return [id, ...encodeVarUint32(payload.length), ...payload];
}

function buildSyntheticWasm(options: {
  readonly includeNames: boolean;
  readonly extraBodyBytes?: number;
}): Uint8Array {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  // Type section: 1 empty func type () -> ()
  const typeSection = encodeSection(1, [1, 0x60, 0, 0]);
  // Import section: 1 imported function (global index 0)
  const importSection = encodeSection(2, [
    1,
    ...encodeString("env"),
    ...encodeString("log"),
    0x00,
    0,
  ]);
  // Function section: 2 defined functions (global indices 1 and 2)
  const funcSection = encodeSection(3, [2, 0, 0]);
  // Export section: export defined func 1 as "dispatch"
  const exportSection = encodeSection(7, [
    1,
    ...encodeString("dispatch"),
    0x00,
    1,
  ]);
  // Code section: func 1 has small body, func 2 has larger body
  const body1 = [0x00, 0x0b]; // 0 locals, end
  const padding = new Array<number>(options.extraBodyBytes ?? 20).fill(0x01); // nop
  const body2 = [0x00, ...padding, 0x0b];
  const codeSection = encodeSection(10, [
    2,
    ...encodeVarUint32(body1.length),
    ...body1,
    ...encodeVarUint32(body2.length),
    ...body2,
  ]);

  const sections = [
    ...header,
    ...typeSection,
    ...importSection,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ];

  if (options.includeNames) {
    const funcNamesPayload = [
      2,
      1,
      ...encodeString(
        "_ZN14tearleads_core6keying12verify_chain17h0123456789abcdefE",
      ),
      2,
      ...encodeString("_ZN7fips20411ml_dsa_sign17hfedcba9876543210E"),
    ];
    const nameSectionPayload = [
      ...encodeString("name"),
      1, // function names subsection
      ...encodeVarUint32(funcNamesPayload.length),
      ...funcNamesPayload,
    ];
    sections.push(...encodeSection(0, nameSectionPayload));
  }

  return new Uint8Array(sections);
}

describe("wasmBinaryInspect", () => {
  it("demangles legacy and v0 Rust symbols cleanly", () => {
    expect(
      demangleSymbolName(
        "_ZN14tearleads_core6keying12verify_chain17h0123456789abcdefE",
      ),
    ).toBe("tearleads_core::keying::verify_chain");
    expect(
      demangleSymbolName(
        "_ZN5prost7message7Message6decode17h1111222233334444E",
      ),
    ).toBe("prost::message::Message::decode");
    expect(
      demangleSymbolName(
        "_RNvNtNtNtNtCsiXrX9U30295_14tearleads_core6keying9container6grants6verify32verify_container_access_manifest",
      ),
    ).toBe(
      "tearleads_core::keying::container::grants::verify::verify_container_access_manifest",
    );
    expect(
      demangleSymbolName(
        "_RNvMs0_NtNtNtNtCsiXrX9U30295_14tearleads_core6keying9container6grants4bodyNtB5_24ContainerAccessEventBody9normalize",
      ),
    ).toBe(
      "<tearleads_core::keying::container::grants::body::ContainerAccessEventBody>::normalize",
    );
    expect(
      demangleSymbolName(
        "_RINvNtCslKI5LAUIUUk_15tearleads_proto2v133dispatch_container_keying_serviceNtNtNtCsiXrX9U30295_14tearleads_core8handlers16keying_container22ContainerKeyingHandlerNtB1h_9CoreErrorNCNvB1f_9route_rpcs_0EB1h_",
      ),
    ).toBe("tearleads_proto::v1::dispatch_container_keying_service");
    expect(
      demangleSymbolName("_RNvINtNtCs1234_7fips2043ntt6reduceKj4_E4step"),
    ).toBe("fips204::ntt::reduce::step");
    expect(
      demangleSymbolName("_RNvMNtCs1234_7fips2036matrixAhj20_6encode"),
    ).toBe("<[u8; _]>::encode");
    expect(
      demangleSymbolName(
        "_ZN14tearleads_core6keying12verify_chain17h0123456789abcdefE.llvm.42",
      ),
    ).toBe("tearleads_core::keying::verify_chain");
    expect(
      demangleSymbolName(
        "tearleads_core::keying::verify_chain::h0123456789abcdef",
      ),
    ).toBe("tearleads_core::keying::verify_chain");
    expect(
      demangleSymbolName(
        "_ZN67_$LT$alloc..vec..Vec$LT$u8$GT$$u20$as$u20$core..ops..drop..Drop$GT$4drop17h0123456789abcdefE.llvm.99",
      ),
    ).toBe("<alloc::vec::Vec<u8> as core::ops::drop::Drop>::drop");
    expect(
      classifyCrateGroup(
        demangleSymbolName(
          "_ZN67_$LT$alloc..vec..Vec$LT$u8$GT$$u20$as$u20$core..ops..drop..Drop$GT$4drop17h0123456789abcdefE.llvm.99",
        ),
      ),
    ).toBe("alloc");
    expect(demangleSymbolName("dispatch")).toBe("dispatch");
  });

  it("classifies workspace sub-modules and external crates cleanly", () => {
    expect(classifyCrateGroup("tearleads_core::keying::verify_chain")).toBe(
      "tearleads_core::keying",
    );
    expect(classifyCrateGroup("tearleads_proto::v1::RpcRequest::decode")).toBe(
      "tearleads_proto::v1",
    );
    expect(classifyCrateGroup("<fips204::Key as core::fmt::Debug>::fmt")).toBe(
      "fips204",
    );
    expect(classifyCrateGroup("__wbindgen_malloc")).toBe("wasm_bindgen");
    expect(classifyCrateGroup("func[42]")).toBe("(unnamed)");
  });

  it("parses sections, imports, code bodies, and name symbols", () => {
    const wasm = buildSyntheticWasm({ includeNames: true, extraBodyBytes: 24 });
    const report = inspectWasmBinary(wasm, { budgetGzipBytes: 1000 });

    expect(report.hasNameSection).toBe(true);
    expect(report.importedFunctions).toBe(1);
    expect(report.definedFunctions).toBe(2);
    expect(report.headroomGzipBytes).toBe(1000 - report.gzipBytes);
    expect(report.topFunctions[0]?.name).toBe("fips204::ml_dsa_sign");
    expect(report.topFunctions[0]?.crateGroup).toBe("fips204");
    expect(report.topFunctions[0]?.index).toBe(2);
    expect(report.topFunctions[1]?.name).toBe(
      "tearleads_core::keying::verify_chain",
    );
    expect(report.topFunctions[1]?.crateGroup).toBe("tearleads_core::keying");
    expect(report.crateGroups.map((group) => group.crateGroup)).toEqual([
      "fips204",
      "tearleads_core::keying",
    ]);
    const fips = report.crateGroups[0];
    expect(fips?.bytes).toBe(report.topFunctions[0]?.bytes);
    expect(fips?.gzipBytes).toBeGreaterThan(0);
    expect(fips?.gzipBytes).toBeLessThan(report.gzipBytes);
  });

  it("gzips each crate group's bodies on their own", () => {
    const small = inspectWasmBinary(
      buildSyntheticWasm({ includeNames: true, extraBodyBytes: 0 }),
    );
    const padded = inspectWasmBinary(
      buildSyntheticWasm({ includeNames: true, extraBodyBytes: 400 }),
    );
    const gzipOf = (report: typeof small, crate: string) =>
      report.crateGroups.find((group) => group.crateGroup === crate)
        ?.gzipBytes ?? 0;
    expect(gzipOf(padded, "fips204")).toBeGreaterThan(gzipOf(small, "fips204"));
    expect(gzipOf(padded, "tearleads_core::keying")).toBe(
      gzipOf(small, "tearleads_core::keying"),
    );
  });

  it("falls back to export names when the custom name section is stripped", () => {
    const wasm = buildSyntheticWasm({ includeNames: false });
    const report = inspectWasmBinary(wasm);

    expect(report.hasNameSection).toBe(false);
    expect(report.topFunctions.map((fn) => fn.name)).toContain("dispatch");
    expect(report.topFunctions.map((fn) => fn.name)).toContain("func[2]");
  });

  it("computes section, crate-group, and function diffs accurately", () => {
    const base = inspectWasmBinary(
      buildSyntheticWasm({ includeNames: true, extraBodyBytes: 10 }),
    );
    const larger = inspectWasmBinary(
      buildSyntheticWasm({ includeNames: true, extraBodyBytes: 40 }),
    );
    const diff = diffWasmSizeReports(base, larger);

    expect(diff.codeDeltaBytes).toBe(30);
    expect(diff.rawDeltaBytes).toBe(30);
    expect(diff.crateGroups[0]).toEqual({
      key: "fips204",
      baseBytes: base.topFunctions[0]?.bytes ?? 0,
      currentBytes: larger.topFunctions[0]?.bytes ?? 0,
      deltaBytes: 30,
    });
  });

  it("rejects non-WASM input", () => {
    expect(() => inspectWasmBinary(new Uint8Array([1, 2, 3, 4]))).toThrow(
      /too small/i,
    );
    expect(() =>
      inspectWasmBinary(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    ).toThrow(/Invalid WebAssembly/i);
  });

  it("formats text reports and round-trips engine-wasm baseline JSON", () => {
    const wasm = buildSyntheticWasm({ includeNames: true, extraBodyBytes: 16 });
    const report = inspectWasmBinary(wasm, {
      budgetGzipBytes: DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
    });
    expect(report.budgetGzipBytes).toBe(2_408_000);
    const text = formatWasmSizeTextReport(
      report,
      "pkg/engine/tearleads_engine_wasm.wasm",
    );
    expect(text).toContain("tearleads_engine_wasm.wasm");
    expect(text).toContain("2,408,000 B");
    const parsed = parseWasmBaselineReport(
      JSON.stringify({ report }),
      "baseline.json",
    );
    expect(parsed.gzipBytes).toBe(report.gzipBytes);
  });

  it("parses --engine, env budgets, --budget-gzip overrides, and invalid flag combinations", () => {
    const coreDefault = parseProfileWasmArgs([], {});
    expect(coreDefault.engine).toBe(false);
    expect(coreDefault.budgetGzipBytes).toBe(DEFAULT_WASM_GZIP_BUDGET_BYTES);

    const engineDefault = parseProfileWasmArgs(["--engine"], {});
    expect(engineDefault.engine).toBe(true);
    expect(engineDefault.budgetGzipBytes).toBe(
      DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES,
    );

    const engineEnv = parseProfileWasmArgs(["--engine"], {
      TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES: "1400000",
    });
    expect(engineEnv.budgetGzipBytes).toBe(1_400_000);

    const explicitOverride = parseProfileWasmArgs(
      ["--engine", "--budget-gzip", "1250000"],
      { TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES: "1400000" },
    );
    expect(explicitOverride.budgetGzipBytes).toBe(1_250_000);

    expect(() =>
      parseProfileWasmArgs(["--engine", "--wasm", "foo.wasm"], {}),
    ).toThrow(/--engine and --wasm cannot be combined/);
    expect(() =>
      parseProfileWasmArgs(["--symbols", "--wasm", "foo.wasm"], {}),
    ).toThrow(/--symbols and --wasm cannot be combined/);
    expect(() => parseProfileWasmArgs(["--json", "--twiggy"], {})).toThrow(
      /--json and --twiggy cannot be combined/,
    );
  });
});
