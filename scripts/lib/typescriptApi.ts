import type { SourceFile } from "typescript/ast";
import { API, type ScriptKind } from "typescript/async";

/** A running compiler. Each instance is a separate process: share one. */
export type TypeScriptApi = API;

/**
 * Runs `use` with one compiler process and closes it afterwards. A process
 * left open keeps the script from exiting.
 */
export async function withTypeScript<T>(
  use: (api: TypeScriptApi) => Promise<T>,
): Promise<T> {
  await using api = new API({ cwd: process.cwd() });
  return await use(api);
}

// Callers start one parse per file at once. Each result waiting to be read
// holds a whole tree, so this bounds memory; more in flight is not faster.
const maxParses = 64;
const waiting: (() => void)[] = [];
let parses = 0;

/**
 * Parses `text`, reading its language from `fileName` unless `scriptKind` is
 * given. The tree is a local copy, so callers walk it synchronously after the
 * compiler has released its own.
 */
export async function parseSourceFile(
  api: TypeScriptApi,
  fileName: string,
  text: string,
  scriptKind?: ScriptKind,
): Promise<SourceFile> {
  while (parses >= maxParses) {
    await new Promise<void>((resume) => waiting.push(resume));
  }
  parses += 1;
  try {
    await using retained = await api.createSourceFile(
      fileName,
      text,
      scriptKind === undefined ? undefined : { scriptKind },
    );
    return retained.sourceFile;
  } finally {
    parses -= 1;
    waiting.shift()?.();
  }
}
