import { expect, test } from "bun:test";
import { basename } from "node:path";
import { replay } from "../harness/chaosRun";
import { recordedRun } from "../harness/chaosWorld";
import { listReplays, readReplay } from "../harness/replayFile";

// Every run that once failed, cut down to what it needs. `CHAOS_REPLAY` names
// another record to run instead, such as the one a failing seed left behind.
const { CHAOS_REPLAY } = process.env;
const paths = CHAOS_REPLAY ? [CHAOS_REPLAY] : await listReplays();

for (const path of paths) {
  const name = basename(path, ".json");
  test(`replay ${name} converges with the access model`, async () => {
    const { operations } = await readReplay(path);
    const applied = await recordedRun(`replay-${name}`, (world, cleanups) =>
      replay(world, cleanups, operations),
    );
    // A skipped operation means the replay no longer does what it was kept for.
    expect(applied.slice(0, operations.length)).toEqual([...operations]);
  }, 240_000);
}
