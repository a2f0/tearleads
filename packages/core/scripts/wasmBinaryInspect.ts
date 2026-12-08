/**
 * Zero-dependency WebAssembly binary section, function-body, and custom `name`
 * section parser for `@tearleads/core` WASM size attribution and diffs.
 */
import { classifyCrateGroup, demangleSymbolName } from "./rustSymbolDemangle";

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

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00] as const;

const SECTION_NAMES: ReadonlyMap<number, string> = new Map([
  [0, "custom"],
  [1, "type"],
  [2, "import"],
  [3, "function"],
  [4, "table"],
  [5, "memory"],
  [6, "global"],
  [7, "export"],
  [8, "start"],
  [9, "element"],
  [10, "code"],
  [11, "data"],
  [12, "data-count"],
]);

class BinaryReader {
  private offset: number;
  private readonly end: number;

  constructor(
    private readonly bytes: Uint8Array,
    start = 0,
    end = bytes.byteLength,
  ) {
    this.offset = start;
    this.end = end;
  }

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  readByte(): number {
    if (this.offset >= this.end) {
      throw new Error("Unexpected end of WASM binary");
    }
    const byte = this.bytes[this.offset];
    if (byte === undefined) {
      throw new Error("Unexpected out-of-bounds WASM read");
    }
    this.offset += 1;
    return byte;
  }

  skip(count: number): void {
    if (count < 0 || this.offset + count > this.end) {
      throw new Error("Unexpected end of WASM binary while skipping");
    }
    this.offset += count;
  }

  readVarUint32(): number {
    let result = 0;
    let shift = 0;
    while (shift < 35) {
      const byte = this.readByte();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return result >>> 0;
      }
      shift += 7;
    }
    throw new Error("Malformed LEB128 varuint32 in WASM binary");
  }

  readString(): string {
    const length = this.readVarUint32();
    if (this.offset + length > this.end) {
      throw new Error("Malformed UTF-8 string length in WASM binary");
    }
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  }
}

function skipLimits(reader: BinaryReader): void {
  const flags = reader.readByte();
  reader.readVarUint32();
  if ((flags & 0x01) !== 0) {
    reader.readVarUint32();
  }
}

function parseImportFunctionCount(
  bytes: Uint8Array,
  start: number,
  end: number,
): number {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  let importedFunctions = 0;
  for (let i = 0; i < count; i += 1) {
    reader.readString(); // module
    reader.readString(); // field
    const kind = reader.readByte();
    if (kind === 0x00) {
      importedFunctions += 1;
      reader.readVarUint32(); // type index
    } else if (kind === 0x01) {
      reader.readByte(); // elemtype
      skipLimits(reader);
    } else if (kind === 0x02) {
      skipLimits(reader);
    } else if (kind === 0x03) {
      reader.readByte(); // valtype
      reader.readByte(); // mutability
    } else {
      throw new Error(`Unsupported WASM import kind 0x${kind.toString(16)}`);
    }
  }
  return importedFunctions;
}

function parseExportFunctionNames(
  bytes: Uint8Array,
  start: number,
  end: number,
): Map<number, string> {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  const names = new Map<number, string>();
  for (let i = 0; i < count; i += 1) {
    const name = reader.readString();
    const kind = reader.readByte();
    const index = reader.readVarUint32();
    if (kind === 0x00 && !names.has(index)) {
      names.set(index, name);
    }
  }
  return names;
}

function parseCodeBodySizes(
  bytes: Uint8Array,
  start: number,
  end: number,
): number[] {
  const reader = new BinaryReader(bytes, start, end);
  const count = reader.readVarUint32();
  const sizes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const bodyStart = reader.position;
    const bodySize = reader.readVarUint32();
    reader.skip(bodySize);
    sizes.push(reader.position - bodyStart);
  }
  return sizes;
}

function parseFunctionNameSubsection(
  bytes: Uint8Array,
  start: number,
  end: number,
): Map<number, string> {
  const reader = new BinaryReader(bytes, start, end);
  const names = new Map<number, string>();
  while (reader.remaining > 0) {
    const subId = reader.readByte();
    const subSize = reader.readVarUint32();
    const subStart = reader.position;
    const subEnd = subStart + subSize;
    if (subEnd > end) {
      throw new Error("Malformed WASM name subsection length");
    }
    if (subId === 1) {
      const subReader = new BinaryReader(bytes, subStart, subEnd);
      const count = subReader.readVarUint32();
      for (let i = 0; i < count; i += 1) {
        const index = subReader.readVarUint32();
        const name = subReader.readString();
        names.set(index, name);
      }
      return names;
    }
    reader.skip(subSize);
  }
  return names;
}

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

    let sectionName = SECTION_NAMES.get(sectionId) ?? `section-${sectionId}`;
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
  const budgetGzipBytes = options.budgetGzipBytes ?? 600_000;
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

/** Computes section, crate-group, and top-function size deltas between two reports. */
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
      new Map(base.sections.map((section) => [section.name, section.bytes])),
      new Map(current.sections.map((section) => [section.name, section.bytes])),
    ),
    crateGroups: diffMaps(
      new Map(base.crateGroups.map((group) => [group.crateGroup, group.bytes])),
      new Map(
        current.crateGroups.map((group) => [group.crateGroup, group.bytes]),
      ),
      limit,
    ),
    topFunctionDeltas: diffMaps(
      new Map(base.topFunctions.map((fn) => [fn.name, fn.bytes])),
      new Map(current.topFunctions.map((fn) => [fn.name, fn.bytes])),
      limit,
    ),
  };
}
