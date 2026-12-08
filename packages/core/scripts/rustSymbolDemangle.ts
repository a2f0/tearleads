/**
 * Zero-dependency Rust legacy (`_ZN...E`) and v0 (RFC 2603 `_R...`) symbol
 * demangler and crate/module classifier for WASM size attribution.
 */

const LEGACY_ESCAPES: readonly (readonly [string, string])[] = [
  ["$SP$", "@"],
  ["$BP$", "*"],
  ["$RF$", "&"],
  ["$LT$", "<"],
  ["$GT$", ">"],
  ["$LP$", "("],
  ["$RP$", ")"],
  ["$C$", ","],
  ["$u20$", " "],
  ["$u27$", "'"],
  ["$u5b$", "["],
  ["$u5d$", "]"],
  ["$u7b$", "{"],
  ["$u7d$", "}"],
  ["$u3b$", ";"],
  ["$u7e$", "~"],
  ["..", "::"],
];

function decodeLegacyRustPart(segment: string): string {
  let out = segment.startsWith("_$") ? segment.slice(1) : segment;
  for (const [needle, replacement] of LEGACY_ESCAPES) {
    if (out.includes(needle)) {
      out = out.split(needle).join(replacement);
    }
  }
  return out;
}

const LLVM_SUFFIX = /\.(llvm|cold|lto_priv)(?:\.[\w]+)*$/;

function demangleLegacyRust(trimmed: string): string | null {
  const coreSymbol = trimmed.replace(LLVM_SUFFIX, "");
  if (!coreSymbol.startsWith("_ZN") || !coreSymbol.endsWith("E")) {
    return null;
  }
  let pos = 3;
  const limit = coreSymbol.length - 1;
  const parts: string[] = [];
  while (pos < limit) {
    let lenEnd = pos;
    while (
      lenEnd < limit &&
      coreSymbol.charCodeAt(lenEnd) >= 48 &&
      coreSymbol.charCodeAt(lenEnd) <= 57
    ) {
      lenEnd += 1;
    }
    if (lenEnd === pos) return null;
    const len = Number(coreSymbol.slice(pos, lenEnd));
    if (!Number.isInteger(len) || lenEnd + len > limit) return null;
    parts.push(decodeLegacyRustPart(coreSymbol.slice(lenEnd, lenEnd + len)));
    pos = lenEnd + len;
  }
  const last = parts[parts.length - 1];
  if (last !== undefined && /^h[0-9a-f]{16}$/.test(last)) {
    parts.pop();
  }
  return parts.length > 0 ? parts.join("::") : null;
}

const BASIC_V0_TYPES: ReadonlyMap<string, string> = new Map([
  ["a", "i8"],
  ["b", "bool"],
  ["c", "char"],
  ["d", "f64"],
  ["e", "str"],
  ["f", "f32"],
  ["h", "u8"],
  ["i", "isize"],
  ["j", "usize"],
  ["l", "i32"],
  ["m", "u32"],
  ["n", "i128"],
  ["o", "u128"],
  ["s", "i16"],
  ["t", "u16"],
  ["u", "()"],
  ["v", "..."],
  ["x", "i64"],
  ["y", "u64"],
  ["z", "!"],
  ["p", "_"],
]);

class V0Parser {
  pos: number;
  private depth = 0;

  constructor(
    private readonly input: string,
    private readonly bodyStart: number,
  ) {
    this.pos = bodyStart;
  }

  private peek(): string {
    return this.input[this.pos] ?? "";
  }

  private next(): string {
    const ch = this.input[this.pos] ?? "";
    if (this.pos < this.input.length) this.pos += 1;
    return ch;
  }

  private readBase62Number(): number {
    if (this.peek() === "_") {
      this.pos += 1;
      return 0;
    }
    let value = 0;
    while (this.pos < this.input.length) {
      const ch = this.next();
      if (ch === "_") return value + 1;
      const code = ch.charCodeAt(0);
      let digit: number;
      if (code >= 48 && code <= 57) digit = code - 48;
      else if (code >= 97 && code <= 122) digit = code - 97 + 10;
      else if (code >= 65 && code <= 90) digit = code - 65 + 36;
      else throw new Error("Invalid base62 digit");
      value = value * 62 + digit;
    }
    throw new Error("Unterminated base62 number");
  }

  private readDisambiguator(): number | null {
    if (this.peek() !== "s") return null;
    this.pos += 1;
    return this.readBase62Number();
  }

  private readIdentifier(): string {
    if (this.peek() === "u") {
      this.pos += 1;
    }
    const start = this.pos;
    while (this.pos < this.input.length) {
      const code = this.input.charCodeAt(this.pos);
      if (code < 48 || code > 57) break;
      this.pos += 1;
    }
    if (this.pos === start) throw new Error("Missing identifier length");
    const len = Number(this.input.slice(start, this.pos));
    if (this.peek() === "_") this.pos += 1;
    if (this.pos + len > this.input.length) {
      throw new Error("Identifier extends past symbol end");
    }
    const ident = this.input.slice(this.pos, this.pos + len);
    this.pos += len;
    return ident;
  }

  private readBackref<T>(reader: () => T): T {
    const offset = this.readBase62Number();
    const saved = this.pos;
    const target = this.bodyStart + offset;
    if (target >= saved || target >= this.input.length) {
      throw new Error("Invalid v0 backref offset");
    }
    this.pos = target;
    const value = reader();
    this.pos = saved;
    return value;
  }

  private skipBinder(): void {
    if (this.peek() === "G") {
      this.pos += 1;
      this.readBase62Number();
    }
  }

  private skipLifetime(): void {
    if (this.next() !== "L") throw new Error("Expected lifetime");
    this.readBase62Number();
  }

  private skipConst(): void {
    const tag = this.next();
    if (tag === "B") {
      this.readBackref(() => this.skipConst());
      return;
    }
    if (tag === "p") return;
    this.pos -= 1;
    this.readType();
    if (this.peek() === "n") this.pos += 1;
    while (this.pos < this.input.length && this.peek() !== "_") {
      this.next();
    }
    if (this.peek() === "_") this.pos += 1;
  }

  private skipGenericArgs(): void {
    while (this.pos < this.input.length && this.peek() !== "E") {
      const ch = this.peek();
      if (ch === "L") {
        this.skipLifetime();
      } else if (ch === "K") {
        this.pos += 1;
        this.skipConst();
      } else {
        this.readType();
      }
    }
    if (this.peek() === "E") this.pos += 1;
  }

  private readTupleType(): string {
    const elems: string[] = [];
    while (this.pos < this.input.length && this.peek() !== "E") {
      elems.push(this.readType());
    }
    if (this.peek() === "E") this.pos += 1;
    return `(${elems.join(", ")})`;
  }

  private readFnType(): string {
    this.skipBinder();
    if (this.peek() === "U") this.pos += 1;
    if (this.peek() === "K") {
      this.pos += 1;
      if (this.peek() === "C") this.pos += 1;
      else this.readIdentifier();
    }
    while (this.pos < this.input.length && this.peek() !== "E") {
      this.readType();
    }
    if (this.peek() === "E") this.pos += 1;
    this.readType();
    return "fn(...)";
  }

  private readDynType(): string {
    this.skipBinder();
    while (this.pos < this.input.length && this.peek() !== "E") {
      this.readPath();
      while (this.peek() === "p") {
        this.pos += 1;
        this.readIdentifier();
        this.readType();
      }
    }
    if (this.peek() === "E") this.pos += 1;
    if (this.peek() === "L") this.skipLifetime();
    return "dyn Trait";
  }

  private readRefType(mutable: boolean): string {
    if (this.peek() === "L") this.skipLifetime();
    return `${mutable ? "&mut " : "&"}${this.readType()}`;
  }

  private readCompoundType(ch: string): string | null {
    switch (ch) {
      case "B":
        return this.readBackref(() => this.readType());
      case "R":
        return this.readRefType(false);
      case "Q":
        return this.readRefType(true);
      case "P":
        return `*const ${this.readType()}`;
      case "O":
        return `*mut ${this.readType()}`;
      case "S":
        return `[${this.readType()}]`;
      case "A": {
        const inner = this.readType();
        this.skipConst();
        return `[${inner}; _]`;
      }
      case "T":
        return this.readTupleType();
      case "F":
        return this.readFnType();
      case "D":
        return this.readDynType();
      default:
        return null;
    }
  }

  readType(): string {
    if (this.depth > 64) throw new Error("Symbol nesting too deep");
    this.depth += 1;
    try {
      const ch = this.next();
      const basic = BASIC_V0_TYPES.get(ch);
      if (basic !== undefined) return basic;
      const compound = this.readCompoundType(ch);
      if (compound !== null) return compound;
      this.pos -= 1;
      return this.readPath();
    } finally {
      this.depth -= 1;
    }
  }

  private readNestedPath(): string {
    const ns = this.next();
    const parent = this.readPath();
    const disambiguator = this.readDisambiguator();
    const ident = this.readIdentifier();
    if (ns === "C") {
      return `${parent}::{{closure#${disambiguator ?? 0}}}`;
    }
    if (ns === "S") {
      return `${parent}::{{shim:${ident || String(disambiguator ?? 0)}}}`;
    }
    return ident ? `${parent}::${ident}` : parent;
  }

  private readImplPath(tag: string): string {
    if (tag !== "Y") {
      this.readDisambiguator();
      this.readPath();
    }
    const selfType = this.readType();
    if (tag === "M") return `<${selfType}>`;
    return `<${selfType} as ${this.readPath()}>`;
  }

  readPath(): string {
    if (this.depth > 64) throw new Error("Symbol nesting too deep");
    this.depth += 1;
    try {
      const tag = this.next();
      if (tag === "B") return this.readBackref(() => this.readPath());
      if (tag === "C") {
        this.readDisambiguator();
        return this.readIdentifier();
      }
      if (tag === "N") return this.readNestedPath();
      if (tag === "M" || tag === "X" || tag === "Y") {
        return this.readImplPath(tag);
      }
      if (tag === "I") {
        const base = this.readPath();
        this.skipGenericArgs();
        return base;
      }
      throw new Error(`Unsupported v0 path tag '${tag}'`);
    } finally {
      this.depth -= 1;
    }
  }
}

function demangleV0Rust(trimmed: string): string | null {
  if (!trimmed.startsWith("_R")) return null;
  // Strip optional dot-suffix LLVM adds during LTO (e.g. `.llvm.12345`).
  const dotIndex = trimmed.indexOf(".");
  const coreSymbol = dotIndex === -1 ? trimmed : trimmed.slice(0, dotIndex);
  try {
    const parser = new V0Parser(coreSymbol, 2);
    const demangled = parser.readPath();
    return demangled.length > 0 ? demangled : null;
  } catch {
    return null;
  }
}

/**
 * Demangles legacy Rust (`_ZN...E`) and Rust v0 (RFC 2603 `_R...`) symbol
 * names; already-demangled and C/wasm-bindgen names pass through unchanged.
 */
export function demangleSymbolName(raw: string): string {
  const trimmed =
    raw.startsWith("__ZN") || raw.startsWith("__R") ? raw.slice(1) : raw;
  const demangled =
    demangleLegacyRust(trimmed) ?? demangleV0Rust(trimmed) ?? raw;
  return demangled.replace(/::h[0-9a-f]{16}$/, "");
}

const WORKSPACE_CRATES = new Set([
  "tearleads_core",
  "tearleads_client",
  "tearleads_viewmodels",
  "tearleads_proto",
  "tearleads_ffi",
  "tearleads_wasm",
]);

/**
 * Maps a demangled function symbol to its owning crate or top-level module
 * group (e.g. `tearleads_core::keying`, `tearleads_proto::v1`, `fips204`, `prost`).
 */
export function classifyCrateGroup(symbol: string): string {
  const cleaned = symbol.replace(/^<+/, "").trim();
  if (cleaned.startsWith("func[")) return "(unnamed)";
  if (cleaned.startsWith("__wbg_") || cleaned.startsWith("__wbindgen_")) {
    return "wasm_bindgen";
  }
  const traitImpl = cleaned.match(/^(.+?)\s+as\s+([^>]+)>/);
  const head = (traitImpl?.[1] ?? cleaned)
    .replace(/^(&mut |&|\*const |\*mut )+/, "")
    .replace(/^<+/, "")
    .replace(/>+$/, "");
  const segments = head
    .split("::")
    .map((segment) => segment.replace(/[<>{}].*$/, "").trim())
    .filter((segment) => segment.length > 0);
  const first = segments[0];
  if (!first) return "(other)";
  if (WORKSPACE_CRATES.has(first) && segments[1]) {
    return `${first}::${segments[1]}`;
  }
  return first;
}
