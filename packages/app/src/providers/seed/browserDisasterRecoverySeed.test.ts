import { afterEach, expect, test } from "bun:test";
import { loadFolderTree } from "@tearleads/app-domain/seed";
import {
  createDocumentHeadLinkSetLoader,
  type SecurityIncident,
} from "@tearleads/client-sdk";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  resetMockServer,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import { createOnlineSeedClient } from "../../../test/helpers/seedAccountClients";
import { runBrowserDisasterRecoverySeed } from "./browserDisasterRecoverySeed";
import { createLiveSeedSession } from "./liveSeedSession";
import {
  createSeedRunTraceEmitter,
  SEED_RUN_TRACE_PATTERN,
} from "./seedRunTrace";

afterEach(resetMockServer, MOCK_SERVER_RESET_TIMEOUT_MS);

function incidentShape(incident: SecurityIncident) {
  return `${incident.code} ${incident.operation} ${incident.objectKind}`;
}

test("records the restore and tampering incidents against the seeded folder, notes, and organization", async () => {
  useTestApiAppHandlers();
  const { db, sdk } = await createOnlineSeedClient("browser-disaster-recovery");
  try {
    const traceLines: string[] = [];
    const trace = createSeedRunTraceEmitter({
      emit: (line) => traceLines.push(line),
      kind: "disaster-recovery",
      runId: 1,
    });
    const announced: SecurityIncident[] = [];
    const unsubscribe = sdk.securityIncidents.subscribe((incident) =>
      announced.push(incident),
    );
    const outcome = await runBrowserDisasterRecoverySeed({
      sdk,
      signal: new AbortController().signal,
      trace,
    });
    unsubscribe();

    expect(outcome.summary).toBe(
      "Seeded disaster recovery fixtures (5 incidents).",
    );
    // The Security tab reads anew on each announced incident.
    expect(announced).toHaveLength(5);

    const session = createLiveSeedSession({
      sdk,
      signal: new AbortController().signal,
    });
    const { nodes } = await loadFolderTree(session);
    const folder = nodes.find((node) => node.name === "Disaster Recovery");
    if (!folder)
      throw new Error("The Disaster Recovery folder was not seeded.");
    // The notes live on the server until a device opens the folder, so read
    // their heads to find the folder each one links.
    const lookupHead = createDocumentHeadLinkSetLoader(
      sdk.containerContents.workflowRuntime(),
    );

    const incidents = (await sdk.securityIncidents.list()) ?? [];
    expect(incidents.map(incidentShape).sort()).toEqual([
      "equivocation document.sync document",
      "hash_mismatch container.destination.verify container",
      "invalid_shape document.sync document",
      "rollback document.sync document",
      "rollback principal.policy.recover principal",
    ]);
    const byShape = new Map(
      incidents.map((incident) => [incidentShape(incident), incident]),
    );
    const documentIds = incidents
      .filter((incident) => incident.objectKind === "document")
      .map((incident) => incident.objectId ?? "");
    expect(new Set(documentIds).size).toBe(3);
    for (const documentId of documentIds) {
      const head = await lookupHead(
        documentId,
        undefined,
        sdk.session.userId ?? undefined,
      );
      expect(
        head === null || head === "not-found" ? [] : head.linkedContainerIds,
      ).toEqual([folder.id]);
    }
    expect(
      byShape.get("hash_mismatch container.destination.verify container")
        ?.objectId,
    ).toBe(folder.id);
    const organizationId = sdk.session.organizationId;
    expect(
      byShape.get("rollback principal.policy.recover principal")?.objectId,
    ).toBe(organizationId);
    for (const incident of incidents) {
      expect(incident.organizationId).toBe(organizationId);
      expect(incident.occurrenceCount).toBe(1);
    }

    // Seeding again reuses the folder and notes and counts each incident again.
    await runBrowserDisasterRecoverySeed({
      sdk,
      signal: new AbortController().signal,
    });
    const reseeded = (await sdk.securityIncidents.list()) ?? [];
    expect(reseeded).toHaveLength(5);
    expect(reseeded.map((incident) => incident.occurrenceCount)).toEqual([
      2, 2, 2, 2, 2,
    ]);
    const folders = (await loadFolderTree(session)).nodes.filter(
      (node) => node.name === "Disaster Recovery",
    );
    expect(folders).toHaveLength(1);

    expect(traceLines).toContain(
      "seed run=1 kind=disaster-recovery summary documents=4 incidents=5",
    );
    for (const line of traceLines) {
      expect(line).toMatch(SEED_RUN_TRACE_PATTERN);
    }
  } finally {
    sdk.dispose();
    db.close();
  }
}, 30_000);
