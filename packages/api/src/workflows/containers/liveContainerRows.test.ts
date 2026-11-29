import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { traceDocumentCreate } from "../../../test/helpers/documentCreateTouchFixture";
import {
  loadLiveContainerOrganizations,
  loadLiveContainerRows,
} from "./liveContainerRows";

test("the document paths' liveness read selects no depth", async () => {
  const containerIds = [crypto.randomUUID()];
  const columnsOf = async (read: () => Promise<Map<string, unknown>>) => {
    const { queries, result } = await traceDocumentCreate(read);
    expect(result.size).toBe(0);
    return queries.map(
      ({ sql }) => /^select (.*) from "containers" /.exec(sql)?.[1],
    );
  };

  // Sync and document create check liveness on every request.
  expect(
    await columnsOf(() => loadLiveContainerOrganizations(db, containerIds)),
  ).toEqual(['"id", "organization_id"']);
  // A container mutation also takes its parent's depth from the same read.
  expect(
    await columnsOf(() => loadLiveContainerRows(db, containerIds)),
  ).toEqual(['"depth", "id", "organization_id"']);
});
