import { expect } from "bun:test";
import type {
  ContainerWriterProjectionResponse,
  HeldDirectoryCitation,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { createContainerWriterProjectionResponse } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  DIRECTORY_ORGANIZATION_ID as ORGANIZATION_ID,
  signedDirectory,
} from "../test/helpers/signedDirectory";
import { encodeSingleContainerProjectionBatch } from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

function projectionWith(
  directory: Awaited<ReturnType<typeof signedDirectory>>,
): ContainerWriterProjectionResponse {
  return {
    ...createContainerWriterProjectionResponse(),
    policyEvidence: {
      organization: null,
      organizationPayloads: [
        {
          reference: {
            keyEpoch: directory.state.keyEpoch,
            keyFingerprint: directory.state.keyFingerprint,
            principalId: ORGANIZATION_ID,
            principalType: "organization",
            stateHash: directory.state.stateHash,
            version: directory.state.version,
          },
          payload: directory.payload,
        },
      ],
      groups: [],
    },
  };
}

/** Serves `projection`, omitting the payloads `omit` names. */
function serve(
  projection: ContainerWriterProjectionResponse,
  omit: (cited: ReadonlySet<string>) => ReadonlySet<string>,
) {
  const hints: Array<readonly string[] | undefined> = [];
  server.use(
    http.post(
      `${apiBaseUrl}/containers/writer-projections/query`,
      async ({ request }) => {
        const body = (await request.json()) as {
          readonly knownCitations?: {
            readonly directories?: readonly string[];
          };
        };
        const directories = body.knownCitations?.directories;
        hints.push(directories);
        const cited = new Set(directories);
        return HttpResponse.json(
          encodeSingleContainerProjectionBatch(
            projection,
            new Set(),
            undefined,
            omit(cited),
          ),
        );
      },
    ),
  );
  return hints;
}

function holding(...citations: HeldDirectoryCitation[]) {
  return { cite: async () => citations };
}

testApiClient(
  "a read cites a held directory payload and refills the one omitted",
  async () => {
    const directory = await signedDirectory("directory-v1");
    const projection = projectionWith(directory);
    const hints = serve(projection, (cited) => cited);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(
      holding({
        directoryState: directory.state,
        directoryPayload: directory.payload,
      }),
    );
    expect(
      await client.getContainerWriterProjection(projection.containerId),
    ).toEqual(projection);
    expect(hints).toEqual([[directory.state.stateHash]]);
  },
);

testApiClient(
  "a held payload that does not hash to its signed state is never cited",
  async () => {
    const directory = await signedDirectory("directory-v1");
    const forged = "forged";
    const projection = projectionWith(directory);
    const hints = serve(projection, (cited) => cited);
    const client = new ApiClient(apiBaseUrl);
    client.setVerifiedManifestCitations(
      holding(
        // Other bytes under the state's hash: the signed state's payload
        // hash refuses them.
        {
          directoryState: directory.state,
          directoryPayload: { ciphertext: forged },
        },
        // A state whose own hash does not recompute.
        {
          directoryState: { ...directory.state, version: 2 },
          directoryPayload: directory.payload,
        },
      ),
    );
    expect(
      await client.getContainerWriterProjection(projection.containerId),
    ).toEqual(projection);
    expect(hints).toEqual([undefined]);
  },
);

testApiClient(
  "a payload omitted without a citation refetches once, complete",
  async () => {
    const directory = await signedDirectory("directory-v1");
    const other = await signedDirectory("directory-v2");
    const projection = projectionWith(directory);
    // A server that omits the payload of a state the request did not cite.
    const hints = serve(projection, (cited) =>
      cited.size > 0 ? new Set([directory.state.stateHash]) : cited,
    );
    const client = new ApiClient(apiBaseUrl);
    const reported: string[] = [];
    client.setOnError((message) => reported.push(message));
    client.setVerifiedManifestCitations(
      holding({
        directoryState: other.state,
        directoryPayload: other.payload,
      }),
    );
    expect(
      await client.getContainerWriterProjection(projection.containerId),
    ).toEqual(projection);
    expect(hints).toEqual([[other.state.stateHash], undefined]);
    expect(reported).toEqual([]);
  },
);
