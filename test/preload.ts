import { afterAll } from "bun:test";

// Read from the modules loaded, not the command line: under `bun test`,
// `Bun.argv` names the current test file but none of the requested targets.
function loadedApiCode(): boolean {
  return Object.keys(require.cache).some((path) =>
    /[\\/]packages[\\/]api(?:-shared)?[\\/]/u.test(path),
  );
}

// Importing the cleanup loads the API, which can outlast the hook's timeout on
// a slow machine, so a run that never loaded it must not.
afterAll(async () => {
  if (!loadedApiCode()) {
    return;
  }
  const { closeApiTestAdapters } = await import("../packages/api/test/cleanup");

  await closeApiTestAdapters();
});
