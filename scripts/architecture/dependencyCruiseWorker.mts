// Runs in Node, not Bun; see dependencyCruise.ts. Node strips the types but
// does not compile, so keep to erasable syntax and package imports.
import { json } from "node:stream/consumers";
import {
  allExtensions,
  cruise,
  format,
  type ICruiseOptions,
} from "dependency-cruiser";

const typeScriptExtensions = [".ts", ".tsx"];
for (const extension of typeScriptExtensions) {
  if (
    !allExtensions.some(
      (candidate) => candidate.extension === extension && candidate.available,
    )
  ) {
    throw new Error(
      `dependency-cruiser cannot read ${extension} files: it found no usable TypeScript.`,
    );
  }
}

const [entryPoints, { outputType = "err", ...options }] = (await json(
  process.stdin,
)) as [string[], ICruiseOptions];
const { output: graph } = await cruise(entryPoints, options);
if (
  typeof graph === "string" ||
  !graph.modules.some(({ source }) =>
    typeScriptExtensions.some((extension) => source.endsWith(extension)),
  )
) {
  throw new Error(
    `dependency-cruiser found no TypeScript modules in ${entryPoints.join(", ")}.`,
  );
}
const report = await format(graph, { outputType });
process.stdout.write(JSON.stringify({ graph, report }));
