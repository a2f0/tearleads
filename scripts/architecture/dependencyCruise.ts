import { resolve } from "node:path";
import type {
  ICruiseOptions,
  ICruiseResult,
  IReporterOutput,
} from "dependency-cruiser";

const worker = resolve(import.meta.dir, "dependencyCruiseWorker.mts");
const nvmrc = resolve(import.meta.dir, "../../.nvmrc");

/**
 * The Node on `PATH`, no older than `.nvmrc`. `bun run` can put a `node` on
 * `PATH` that is Bun itself, so this asks the executable what it is.
 */
export async function requireNode(
  executable = Bun.which("node"),
): Promise<string> {
  const pin = (await Bun.file(nvmrc).text()).trim();
  const requirement = `The dependency graph needs Node ${pin} or newer (see .nvmrc)`;
  const missing = new Error(`${requirement}; no Node was found on PATH.`);
  if (executable === null) throw missing;
  const { exitCode, stderr, stdout } = Bun.spawnSync([
    executable,
    "--print",
    "process.versions.bun ? '' : process.versions.node",
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `${requirement}; ${executable} did not start:\n${stderr.toString().trim()}`,
    );
  }
  const version = stdout.toString().trim();
  if (version === "") throw missing;
  if (Bun.semver.order(version, pin) < 0) {
    throw new Error(`${requirement}; ${executable} is ${version}.`);
  }
  return executable;
}

interface DependencyCruise {
  readonly graph: ICruiseResult;
  /** The graph in `options.outputType`, or as rule violations. */
  readonly report: IReporterOutput;
}

/**
 * Cruises `entryPoints` in a Node process. dependency-cruiser parses with
 * `typescript/sync`, which cannot run in Bun yet (oven-sh/bun#39747). Without
 * a working compiler it would skip every `.ts` file, so the worker fails then.
 *
 * Import only types from dependency-cruiser in Bun: loading it there starts a
 * compiler that never exits.
 */
export async function cruiseDependencies(
  entryPoints: readonly string[],
  options: ICruiseOptions,
  node?: string,
): Promise<DependencyCruise> {
  const cruise = Bun.spawn([node ?? (await requireNode()), worker], {
    stderr: "pipe",
    stdin: new Blob([JSON.stringify([entryPoints, options])]),
    stdout: "pipe",
  });
  const [output, errors, exitCode] = await Promise.all([
    new Response(cruise.stdout).text(),
    new Response(cruise.stderr).text(),
    cruise.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(
      `dependency-cruiser failed with exit code ${exitCode}:\n${errors.trim()}`,
    );
  }
  process.stderr.write(errors);
  return JSON.parse(output) as DependencyCruise;
}
