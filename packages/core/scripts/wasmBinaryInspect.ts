/**
 * Zero-dependency WebAssembly binary section, function-body, and custom `name`
 * section parser for `@tearleads/core` WASM size attribution and diffs.
 */
import { classifyCrateGroup, demangleSymbolName } from "./rustSymbolDemangle";
import {
  BinaryReader,
  parseCodeBodySizes,
  parseExportFunctionNames,
  parseFunctionNameSubsection,
  parseImportFunctionCount,
  SECTION_NAMES,
  WASM_MAGIC,
} from "./wasmSectionReader";

export { classifyCrateGroup, demangleSymbolName } from "./rustSymbolDemangle";

export interface WasmSectionSize {
  readonly id: number;
  readonly name: string;
  readonly bytes: number;
  readonly pctOfRaw: number;
}

export interface WasmFunctionSize {
  readonly index: number;
  readonly name: string;
  readonly crateGroup: string;
  readonly bytes: number;
  readonly pctOfCode: number;
}

export interface WasmCrateGroupSize {
  readonly crateGroup: string;
  readonly functionCount: number;
  readonly bytes: number;
  readonly pctOfCode: number;
}

export interface WasmSizeReport {
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly budgetGzipBytes: number;
  readonly headroomGzipBytes: number;
  readonly importedFunctions: number;
  readonly definedFunctions: number;
  readonly codeBytes: number;
  readonly hasNameSection: boolean;
  readonly sections: readonly WasmSectionSize[];
  readonly crateGroups: readonly WasmCrateGroupSize[];
  readonly topFunctions: readonly WasmFunctionSize[];
}

export interface WasmSizeDeltaEntry {
  readonly key: string;
  readonly baseBytes: number;
  readonly currentBytes: number;
  readonly deltaBytes: number;
}

export interface WasmSizeDiff {
  readonly rawDeltaBytes: number;
  readonly gzipDeltaBytes: number;
  readonly codeDeltaBytes: number;
  readonly sections: readonly WasmSizeDeltaEntry[];
  readonly crateGroups: readonly WasmSizeDeltaEntry[];
  readonly topFunctionDeltas: readonly WasmSizeDeltaEntry[];
}

/** Default gzip ceiling matching `TEARLEADS_WASM_MAX_GZIP_BYTES` in `scripts/buildWasm.sh`. */
export const DEFAULT_WASM_GZIP_BUDGET_BYTES = 600_000;

/**
 * Default gzip ceiling matching `TEARLEADS_ENGINE_WASM_MAX_GZIP_BYTES` in
 * `scripts/buildEngineWasm.sh` (raised from 2,150,000B in Wave 7A when linking
 * `tearleads-engine::seed` + device-first mutations + intent-replay lanes).
 */
export const DEFAULT_ENGINE_WASM_GZIP_BUDGET_BYTES = 2_250_000;

function roundPct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Number(((part / total) * 100).toFixed(2));
}

export interface InspectWasmOptions {
  readonly topFunctions?: number;
  readonly budgetGzipBytes?: number;
}

interface ParsedWasmSections {
  readonly sections: Map<string, { id: number; bytes: number }>;
  readonly importedFunctions: number;
  readonly exportNames: Map<number, string>;
  readonly functionNames: Map<number, string>;
  readonly codeBodySizes: number[];
  readonly hasNameSection: boolean;
}

function validateWasmHeader(bytes: Uint8Array): void {
  if (bytes.byteLength < WASM_MAGIC.length) {
    throw new Error("Input is too small to be a valid WebAssembly binary");
  }
  for (let i = 0; i < WASM_MAGIC.length; i += 1) {
    if (bytes[i] !== WASM_MAGIC[i]) {
      throw new Error("Invalid WebAssembly binary header or version");
    }
  }
}

function parseCustomSection(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
): {
  readonly sectionName: string;
  readonly functionNames?: Map<number, string>;
} {
  const customReader = new BinaryReader(bytes, payloadStart, payloadEnd);
  const customName = customReader.readString();
  const sectionName = `custom:${customName}`;
  if (customName !== "name") {
    return { sectionName };
  }
  return {
    sectionName,
    functionNames: parseFunctionNameSubsection(
      bytes,
      customReader.position,
      payloadEnd,
    ),
  };
}

function parseWasmSections(bytes: Uint8Array): ParsedWasmSections {
  const reader = new BinaryReader(bytes, WASM_MAGIC.length);
  const sections = new Map<string, { id: number; bytes: number }>();
  let importedFunctions = 0;
  let exportNames = new Map<number, string>();
  let functionNames = new Map<number, string>();
  let codeBodySizes: number[] = [];

  while (reader.remaining > 0) {
    const sectionStart = reader.position;
    const sectionId = reader.readByte();
    const payloadSize = reader.readVarUint32();
    const payloadStart = reader.position;
    const payloadEnd = payloadStart + payloadSize;
    if (payloadEnd > bytes.byteLength) {
      throw new Error(`WASM section ${sectionId} exceeds binary length`);
    }

    let sectionName: string =
      SECTION_NAMES[sectionId] ?? `section-${sectionId}`;
    switch (sectionId) {
      case 0: {
        const custom = parseCustomSection(bytes, payloadStart, payloadEnd);
        sectionName = custom.sectionName;
        if (custom.functionNames) functionNames = custom.functionNames;
        break;
      }
      case 2:
        importedFunctions = parseImportFunctionCount(
          bytes,
          payloadStart,
          payloadEnd,
        );
        break;
      case 7:
        exportNames = parseExportFunctionNames(bytes, payloadStart, payloadEnd);
        break;
      case 10:
        codeBodySizes = parseCodeBodySizes(bytes, payloadStart, payloadEnd);
        break;
      default:
        break;
    }

    const existing = sections.get(sectionName);
    sections.set(sectionName, {
      id: sectionId,
      bytes: (existing?.bytes ?? 0) + (payloadEnd - sectionStart),
    });
    reader.skip(payloadSize);
  }

  return {
    sections,
    importedFunctions,
    exportNames,
    functionNames,
    codeBodySizes,
    hasNameSection: functionNames.size > 0,
  };
}

function aggregateCrateGroups(
  allFunctions: readonly WasmFunctionSize[],
  codeBytes: number,
): WasmCrateGroupSize[] {
  const groupMap = new Map<string, { functionCount: number; bytes: number }>();
  for (const fn of allFunctions) {
    const existing = groupMap.get(fn.crateGroup);
    groupMap.set(fn.crateGroup, {
      functionCount: (existing?.functionCount ?? 0) + 1,
      bytes: (existing?.bytes ?? 0) + fn.bytes,
    });
  }
  return [...groupMap.entries()]
    .map(([crateGroup, info]) => ({
      crateGroup,
      functionCount: info.functionCount,
      bytes: info.bytes,
      pctOfCode: roundPct(info.bytes, codeBytes),
    }))
    .sort((left, right) => right.bytes - left.bytes);
}

/** Parses a WebAssembly binary and computes section, crate, and function sizes. */
export function inspectWasmBinary(
  bytes: Uint8Array,
  options: InspectWasmOptions = {},
): WasmSizeReport {
  const topLimit = options.topFunctions ?? 25;
  const budgetGzipBytes =
    options.budgetGzipBytes ?? DEFAULT_WASM_GZIP_BUDGET_BYTES;
  validateWasmHeader(bytes);
  const parsed = parseWasmSections(bytes);

  const rawBytes = bytes.byteLength;
  const gzipBytes = Bun.gzipSync(new Uint8Array(bytes)).byteLength;
  const codeBytes = parsed.codeBodySizes.reduce((sum, size) => sum + size, 0);

  const sections: WasmSectionSize[] = [...parsed.sections.entries()]
    .map(([name, info]) => ({
      id: info.id,
      name,
      bytes: info.bytes,
      pctOfRaw: roundPct(info.bytes, rawBytes),
    }))
    .sort((left, right) => right.bytes - left.bytes);

  const allFunctions: WasmFunctionSize[] = parsed.codeBodySizes.map(
    (bodyBytes, localIndex) => {
      const globalIndex = parsed.importedFunctions + localIndex;
      const rawName =
        parsed.functionNames.get(globalIndex) ??
        parsed.exportNames.get(globalIndex) ??
        `func[${globalIndex}]`;
      const name = demangleSymbolName(rawName);
      return {
        index: globalIndex,
        name,
        crateGroup: classifyCrateGroup(name),
        bytes: bodyBytes,
        pctOfCode: roundPct(bodyBytes, codeBytes),
      };
    },
  );

  const crateGroups = aggregateCrateGroups(allFunctions, codeBytes);
  const topFunctions = [...allFunctions]
    .sort((left, right) => right.bytes - left.bytes)
    .slice(0, topLimit);

  return {
    rawBytes,
    gzipBytes,
    budgetGzipBytes,
    headroomGzipBytes: budgetGzipBytes - gzipBytes,
    importedFunctions: parsed.importedFunctions,
    definedFunctions: parsed.codeBodySizes.length,
    codeBytes,
    hasNameSection: parsed.hasNameSection,
    sections,
    crateGroups,
    topFunctions,
  };
}

function diffMaps(
  base: ReadonlyMap<string, number>,
  current: ReadonlyMap<string, number>,
  limit?: number,
): WasmSizeDeltaEntry[] {
  const keys = new Set<string>([...base.keys(), ...current.keys()]);
  const entries: WasmSizeDeltaEntry[] = [];
  for (const key of keys) {
    const baseBytes = base.get(key) ?? 0;
    const currentBytes = current.get(key) ?? 0;
    const deltaBytes = currentBytes - baseBytes;
    if (deltaBytes !== 0) {
      entries.push({ key, baseBytes, currentBytes, deltaBytes });
    }
  }
  entries.sort(
    (left, right) => Math.abs(right.deltaBytes) - Math.abs(left.deltaBytes),
  );
  return limit === undefined ? entries : entries.slice(0, limit);
}

function toByteMap<T extends { readonly bytes: number }>(
  items: readonly T[],
  keyOf: (item: T) => string,
): Map<string, number> {
  return new Map(items.map((item) => [keyOf(item), item.bytes]));
}

/**
 * Computes section, crate-group, and top-function size deltas between two reports.
 *
 * `topFunctionDeltas` diffs each report's captured `topFunctions` list, so a
 * function that drops below the captured top-N threshold appears with `0` bytes;
 * raise `--top` when tracking tail functions across diffs.
 */
export function diffWasmSizeReports(
  base: WasmSizeReport,
  current: WasmSizeReport,
  limit = 20,
): WasmSizeDiff {
  return {
    rawDeltaBytes: current.rawBytes - base.rawBytes,
    gzipDeltaBytes: current.gzipBytes - base.gzipBytes,
    codeDeltaBytes: current.codeBytes - base.codeBytes,
    sections: diffMaps(
      toByteMap(base.sections, (s) => s.name),
      toByteMap(current.sections, (s) => s.name),
    ),
    crateGroups: diffMaps(
      toByteMap(base.crateGroups, (g) => g.crateGroup),
      toByteMap(current.crateGroups, (g) => g.crateGroup),
      limit,
    ),
    topFunctionDeltas: diffMaps(
      toByteMap(base.topFunctions, (f) => f.name),
      toByteMap(current.topFunctions, (f) => f.name),
      limit,
    ),
  };
}
