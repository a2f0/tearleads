import { expect } from "bun:test";
import {
  type PrincipalPolicySnapshotPage,
  SESSION_ERROR_CODES,
} from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { createPrincipalPolicyBundleResponse } from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import { principalPolicyPageResponse } from "../test/helpers/principalPolicyPage";
import { ApiClient } from "./ApiClient";

function fixture() {
  const bundle = createPrincipalPolicyBundleResponse();
  bundle.currentState.version = 66;
  bundle.currentState.stateHash = "a".repeat(64);
  bundle.previousStates = Array.from({ length: 65 }, (_, index) => ({
    state: { ...bundle.currentState, version: index + 1 },
    projection: bundle.currentProjection,
    grants: [],
  }));
  const source = {
    head: { ...bundle.currentState },
    grant: "opaque-server-read-grant",
  };
  const cursors: number[] = [];
  const knownHashes: (string | null)[] = [];
  const control: {
    corrupt?: (page: PrincipalPolicySnapshotPage) => void;
    preparing: boolean;
    /** Serve the head even when the request names it as held. */
    ignoreKnown?: boolean;
    /** Answers a page request itself, or lets the page be served. */
    intercept?: (request: Request, after: number) => Response | undefined;
  } = { preparing: false };
  server.use(
    http.get(`${apiBaseUrl}/principals/history`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get("grant")).toBe("opaque-server-read-grant");
      const after = Number(query.get("afterVersion"));
      cursors.push(after);
      knownHashes.push(query.get("knownStateHash"));
      const intercepted = control.intercept?.(request, after);
      if (intercepted) return intercepted;
      if (control.preparing) {
        control.preparing = false;
        return HttpResponse.json(
          {
            code: "principal_history_preparation_pending",
            committed: false,
            progressToken: "a".repeat(64),
          },
          { status: 202 },
        );
      }
      const full = principalPolicyPageResponse(bundle, after);
      const page: PrincipalPolicySnapshotPage = {
        currentState: full.currentState,
        currentGrants: full.currentGrants,
        currentProjection: full.currentProjection,
        previousStates: full.previousStates,
        historyPage: full.historyPage,
      };
      const beforeState = JSON.stringify(page.currentState);
      if (after > 0) control.corrupt?.(page);
      const stateChanged = JSON.stringify(page.currentState) !== beforeState;
      return HttpResponse.json(
        !control.ignoreKnown &&
          !stateChanged &&
          query.get("knownStateHash") === page.currentState.stateHash
          ? { ...page, currentState: null }
          : page,
      );
    }),
  );
  return {
    bundle,
    source,
    cursors,
    knownHashes,
    control,
    client: new ApiClient(apiBaseUrl),
  };
}

testApiClient(
  "public history lazily reads its pinned source across preparation and consumer mutation",
  async () => {
    const f = fixture();
    f.control.preparing = true;
    const pages = f.client.getProjectionPolicyHistoryPages(f.source);
    const first = await pages.next();
    expect(first.value).toMatchObject({
      ok: true,
      data: { historyPage: { afterVersion: 0 } },
    });
    expect(f.cursors).toEqual([0, 0]);
    // The consumer cannot change later request pins by retaining its input/page.
    f.source.grant = "changed";
    f.source.head.version = 100;
    if (first.value?.ok) first.value.data.historyPage.nextAfterVersion = null;
    const versions: number[] = [];
    for await (const result of pages) {
      expect(result.ok).toBe(true);
      if (result.ok)
        versions.push(
          ...result.data.previousStates.map(({ state }) => state.version),
        );
    }
    expect(versions).toEqual(Array.from({ length: 33 }, (_, i) => i + 33));
    expect(f.cursors).toEqual([0, 0, 32, 64]);
    expect(f.knownHashes).toEqual([
      null,
      null,
      f.bundle.currentState.stateHash,
      f.bundle.currentState.stateHash,
    ]);
  },
);

const corruptions: readonly [
  string,
  (page: PrincipalPolicySnapshotPage) => void,
][] = [
  [
    "head substitution",
    (page) => {
      page.currentState.stateHash = "b".repeat(64);
    },
  ],
  [
    "head growth",
    (page) => {
      page.currentState.version += 1;
    },
  ],
  [
    "key substitution",
    (page) => {
      page.currentState.keyEpoch += 1;
    },
  ],
  [
    "current projection drift",
    (page) => {
      page.currentProjection.push({
        identityBundleFingerprint: "a".repeat(64),
        userId: "new-user",
        role: "admin",
      });
    },
  ],
  [
    "history gap",
    (page) => {
      page.previousStates.shift();
    },
  ],
  [
    "history scope",
    (page) => {
      const entry = page.previousStates[0];
      if (entry) entry.state.principalId = "other";
    },
  ],
  [
    "repeated cursor",
    (page) => {
      page.historyPage.nextAfterVersion = 32;
    },
  ],
  [
    "cursor mismatch",
    (page) => {
      page.historyPage.afterVersion = 0;
    },
  ],
  [
    "premature end",
    (page) => {
      page.historyPage.nextAfterVersion = null;
    },
  ],
  [
    "oversized page",
    (page) => {
      const entry = page.previousStates[0];
      if (entry) page.previousStates.push(entry);
    },
  ],
];
for (const [label, corrupt] of corruptions)
  testApiClient(`public history rejects ${label}`, async () => {
    const f = fixture();
    f.control.corrupt = corrupt;
    const results = await Array.fromAsync(
      f.client.getProjectionPolicyHistoryPages(f.source),
    );
    expect(results).toHaveLength(2);
    expect(results[0]?.ok).toBe(true);
    expect(results[1]).toMatchObject({ ok: false, kind: "shape" });
    expect(f.cursors).toEqual([0, 32]);
  });

testApiClient(
  "public history accepts a caller-authenticated prefix and rejects invalid cursors before HTTP",
  async () => {
    const f = fixture();
    const results = await Array.fromAsync(
      f.client.getProjectionPolicyHistoryPages(f.source, { afterVersion: 64 }),
    );
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      ok: true,
      data: { historyPage: { afterVersion: 64, nextAfterVersion: null } },
    });
    expect(f.cursors).toEqual([64]);
    for (const afterVersion of [-1, 0.5, 66, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        await Array.fromAsync(
          f.client.getProjectionPolicyHistoryPages(f.source, { afterVersion }),
        ),
      ).toMatchObject([{ ok: false, kind: "shape" }]);
    }
    expect(f.cursors).toEqual([64]);
  },
);

testApiClient(
  "a retired projection iterator cannot start a new request",
  async () => {
    const f = fixture();
    f.client.setAuthToken("original");
    const pages = f.client.getProjectionPolicyHistoryPages(f.source);
    f.client.setAuthToken(null);
    f.client.setAuthToken("replacement");
    expect((await pages.next()).value).toMatchObject({
      ok: false,
      kind: "cancelled",
    });
    expect(f.cursors).toEqual([]);
  },
);

testApiClient(
  "public history stops when identity changes while a consumer verifies a page",
  async () => {
    const f = fixture();
    const pages = f.client.getProjectionPolicyHistoryPages(f.source);
    await pages.next();
    f.client.setAuthToken("changed-identity");
    expect((await pages.next()).value).toMatchObject({
      ok: false,
      kind: "cancelled",
      code: "principal_history_context_changed",
    });
    expect((await pages.next()).done).toBe(true);
    expect(f.cursors).toEqual([0]);
  },
);

for (const change of ["identity", "cancellation"] as const) {
  testApiClient(
    `public history stops after ${change} during a later response`,
    async () => {
      const f = fixture();
      f.client.setAuthToken("original-session");
      const abort = new AbortController();
      let errors = 0;
      f.client.setOnError(() => {
        errors += 1;
      });
      f.control.intercept = (_request, after) => {
        if (after === 0) return undefined;
        if (change === "identity") f.client.setAuthToken("another-session");
        else abort.abort();
        return undefined;
      };
      const results = await Array.fromAsync(
        f.client.getProjectionPolicyHistoryPages(f.source, {
          signal: abort.signal,
        }),
      );
      expect(results).toHaveLength(2);
      expect(results[0]?.ok).toBe(true);
      expect(results[1]).toMatchObject({ ok: false, kind: "cancelled" });
      expect(f.cursors).toEqual([0, 32]);
      expect(errors).toBe(0);
    },
  );

  testApiClient(
    `public history refuses completion after ${change} while its final page is consumed`,
    async () => {
      const f = fixture();
      f.client.setAuthToken("original-session");
      const abort = new AbortController();
      const pages = f.client.getProjectionPolicyHistoryPages(f.source, {
        afterVersion: 64,
        signal: abort.signal,
      });
      expect((await pages.next()).value?.ok).toBe(true);
      if (change === "identity") f.client.setAuthToken("another-session");
      else abort.abort();
      expect(await pages.next()).toMatchObject({
        done: false,
        value: { ok: false, kind: "cancelled" },
      });
      expect((await pages.next()).done).toBe(true);
      expect(f.cursors).toEqual([64]);
    },
  );
}

testApiClient(
  "advancing public history pages may renew a session again",
  async () => {
    const f = fixture();
    f.client.setAuthToken("session-0");
    let renewals = 0;
    let errors = 0;
    f.client.setOnError(() => {
      errors += 1;
    });
    f.client.setOnSessionExpired(() => {
      renewals += 1;
      f.client.setAuthToken(`session-${renewals}`);
      return true;
    });
    f.control.intercept = (request, after) =>
      request.headers.get("Authorization") ===
      `Bearer ${after === 64 ? "session-2" : "session-1"}`
        ? undefined
        : HttpResponse.json(
            {
              code: SESSION_ERROR_CODES.refreshRequired,
              error: "Expired session",
            },
            { status: 401 },
          );
    const results = await Array.fromAsync(
      f.client.getProjectionPolicyHistoryPages(f.source),
    );
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(f.cursors).toEqual([0, 0, 32, 64, 64]);
    expect([renewals, errors]).toEqual([2, 0]);
  },
);

testApiClient(
  "public history fills a held head state the server omitted on every page",
  async () => {
    const f = fixture();
    const knownCurrentState = structuredClone(f.bundle.currentState);
    knownCurrentState.createdAt = "held-copy";
    const results = await Array.fromAsync(
      f.client.getProjectionPolicyHistoryPages(f.source, {
        knownCurrentState,
      }),
    );
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    for (const result of results)
      if (result.ok)
        expect(result.data.currentState).toEqual(knownCurrentState);
    expect(f.cursors).toEqual([0, 32, 64]);
    expect(f.knownHashes).toEqual(
      Array(3).fill(f.bundle.currentState.stateHash),
    );
  },
);

testApiClient(
  "public history refuses an ambiguous or mismatched held head state",
  async () => {
    const f = fixture();
    const knownCurrentState = structuredClone(f.bundle.currentState);
    // A held state must name exactly the source head; refuse before HTTP.
    for (const mismatch of [
      { ...knownCurrentState, keyEpoch: knownCurrentState.keyEpoch + 1 },
      { ...knownCurrentState, stateHash: "b".repeat(64) },
    ])
      expect(
        await Array.fromAsync(
          f.client.getProjectionPolicyHistoryPages(f.source, {
            knownCurrentState: mismatch,
          }),
        ),
      ).toMatchObject([{ ok: false, kind: "shape" }]);
    expect(f.cursors).toEqual([]);
    // A served state answers only a request that named none.
    f.control.ignoreKnown = true;
    expect(
      await Array.fromAsync(
        f.client.getProjectionPolicyHistoryPages(f.source, {
          knownCurrentState,
        }),
      ),
    ).toMatchObject([{ ok: false, kind: "shape" }]);
    server.use(
      http.get(`${apiBaseUrl}/principals/history`, () =>
        HttpResponse.json({
          ...principalPolicyPageResponse(f.bundle, 0),
          currentState: null,
        }),
      ),
    );
    expect(
      await Array.fromAsync(f.client.getProjectionPolicyHistoryPages(f.source)),
    ).toMatchObject([{ ok: false, kind: "shape" }]);
  },
);
