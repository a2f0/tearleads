import { afterEach, expect, test } from "bun:test";
import { act } from "@testing-library/react";
import { waitForAppTestRuntimeToSettle } from "../../../../test/helpers/appRuntimeIdle";
import {
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
  getPaneRoot,
  renderSinglePane,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  openExplorer,
  openExplorerContainerInfo,
} from "../../../../test/helpers/dual-pane/dualPaneExplorerKit";
import { resetDualPaneTestEnvironment } from "../../../../test/helpers/dual-pane/dualPaneScenarioKit";
import {
  listProxiedApiRequests,
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import {
  requestPath,
  summarizeProxiedApiRequests,
} from "../../../../test/helpers/pane/dualPaneRequestSummary";

afterEach(resetDualPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

const CONTAINER_WRITER_PROJECTION_PATTERN =
  /^\/containers\/writer-projections\/query$/u;
const ORGANIZATION_READ_MODEL_PATTERN = /^\/organizations\/[^/]+\/read-model$/u;
const CONTAINER_DOCUMENT_FANOUT_PATTERNS = [
  { method: "GET", pattern: /^\/containers$/u },
  { method: "GET", pattern: /^\/containers\/[^/]+\/documents$/u },
  { method: "POST", pattern: /^\/documents\/[^/]+\/sync$/u },
] as const;

function countMatchingRequests(
  requests: readonly { method: string; url: string }[],
  method: string,
  pattern: RegExp,
): number {
  return requests.filter(
    (request) =>
      request.method === method && pattern.test(requestPath(request.url)),
  ).length;
}

function countContainerWriterProjectionReads(
  requests: readonly { method: string; url: string }[],
): number {
  return countMatchingRequests(
    requests,
    "POST",
    CONTAINER_WRITER_PROJECTION_PATTERN,
  );
}

function listContainerDocumentFanoutRequests(
  requests: ReturnType<typeof listProxiedApiRequests>,
) {
  return requests.filter((request) =>
    CONTAINER_DOCUMENT_FANOUT_PATTERNS.some(
      ({ method, pattern }) =>
        request.method === method && pattern.test(requestPath(request.url)),
    ),
  );
}

function expectContainerInfoRequestBoundary(
  label: string,
  requests: ReturnType<typeof listProxiedApiRequests>,
  expectedReadModelRequestCount: number,
): void {
  const requestSummary = summarizeProxiedApiRequests(requests);
  expect(
    countMatchingRequests(requests, "GET", ORGANIZATION_READ_MODEL_PATTERN),
    `${label} should perform ${expectedReadModelRequestCount} detail-scoped organization feed reconciles.\nrequests=\n${requestSummary}`,
  ).toBe(expectedReadModelRequestCount);
  expect(
    countContainerWriterProjectionReads(requests),
    `${label} should reuse Explorer's cached container writer projection.\nrequests=\n${requestSummary}`,
  ).toBe(0);
  expect(
    listContainerDocumentFanoutRequests(requests),
    `${label} must not trigger container listing, document listing, or document sync fanout.\nrequests=\n${requestSummary}`,
  ).toEqual([]);
}

async function settle(): Promise<void> {
  await act(async () => {
    await waitForAppTestRuntimeToSettle({ apiQuietMs: 200, timeoutMs: 15_000 });
  });
}

async function setupSettledExplorerPane(): Promise<HTMLElement> {
  useTestApiAppHandlers();
  const pane = getPaneRoot(renderSinglePane(), "left");
  await waitForSinglePaneProvisioning(pane);
  await settle();
  await openExplorer(pane);
  await settle();
  return pane;
}

async function measureContainerInfoBoundary(
  pane: HTMLElement,
  label: string,
  expectedReadModelRequestCount: number,
): Promise<void> {
  const requestStartIndex = listProxiedApiRequests().length;
  await openExplorerContainerInfo(pane, "/");
  await settle();
  expectContainerInfoRequestBoundary(
    label,
    listProxiedApiRequests().slice(requestStartIndex),
    expectedReadModelRequestCount,
  );
}

// Creating a container authors its writer projection locally, and the create
// path now primes it (ApiClient.primeContainerWriterProjection from
// createWithMetadata). So the first write under a just-created container must
// reuse that primed projection instead of issuing a cold
// POST /containers/writer-projections/query — which is what it did before.
test(
  "writing into a just-created container reuses its primed writer projection",
  async () => {
    const pane = await setupSettledExplorerPane();

    await createChildContainer(pane, "PrimedSub");
    await settle();

    const beforeNote = listProxiedApiRequests().length;
    await createNoteInContainer(pane, "PrimedSub", "Primed note");
    await settle();

    const noteWindow = listProxiedApiRequests().slice(beforeNote);
    const containerProjectionReads =
      countContainerWriterProjectionReads(noteWindow);
    expect(
      containerProjectionReads,
      "Creating a note in a just-created container should reuse the primed " +
        `container writer projection, but it issued ${containerProjectionReads} ` +
        `query request(s).\nrequests=\n${summarizeProxiedApiRequests(noteWindow)}`,
    ).toBe(0);
    // Sanity: the note was actually created, so the 0 GETs reflects real reuse
    // rather than a skipped write.
    expect(
      noteWindow.some(
        (request) =>
          request.method === "POST" &&
          requestPath(request.url) === "/documents",
      ),
    ).toBe(true);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);

test(
  "container info uses the primed active org read model with zero read-model requests",
  async () => {
    const pane = await setupSettledExplorerPane();

    await measureContainerInfoBoundary(pane, "Initial container-info mount", 0);

    await selectContainerAndWaitForItemTable(pane, "/");
    await settle();
    await measureContainerInfoBoundary(pane, "Warm container-info remount", 0);
  },
  DUAL_PANE_ATTACHMENT_TEST_TIMEOUT_MS,
);
