import { expect, test } from "bun:test";
import type { PayloadAuditSummary } from "./payloadAuditSummary";
import { formatPayloadAuditMarkdown } from "./payloadMarkdown";

const fullSummary: PayloadAuditSummary = {
  requests: 4,
  requestBytes: 1_200,
  responseBytes: 4_000,
  echoBytes: 200,
  redeliveredBytes: 400,
  reDownloadedUploadBytes: 600,
  manifestCitations: 3,
  exactHeadRereadsCount: 2,
  byPane: [
    {
      pane: "pane-a",
      requests: 4,
      requestBytes: 1_200,
      responseBytes: 4_000,
      redeliveredBytes: 400,
      reDownloadedUploadBytes: 600,
    },
  ],
  byRoute: [
    {
      route: "GET /a|b",
      requests: 4,
      requestBytes: 1_200,
      responseBytes: 4_000,
      echoBytes: 200,
      redeliveredBytes: 400,
      reDownloadedUploadBytes: 600,
      manifestCitations: 3,
      topRequestFields: [],
      topResponseFields: [
        { field: "policy", bytes: 2_500 },
        { field: "events", bytes: 1_500 },
      ],
    },
  ],
  exactHeadRereads: [
    {
      pane: "pane-a",
      route: "GET /a|b",
      principal: "org:1|2",
      version: "3|4",
      stateHash: "abc123",
      extraReads: 2,
    },
  ],
  topIssuers: [
    {
      route: "GET /a|b",
      stack: "foo|bar -> baz",
      count: 3,
    },
  ],
};

test("formats payload audit summary with all four tables and exact alignments", () => {
  expect(
    formatPayloadAuditMarkdown("Payload audit: Demo (#1)", fullSummary),
  ).toEqual([
    "",
    "## Payload audit: Demo (#1)",
    "",
    "4 requests, 1,200 B sent, 4,000 B received. Tracked wire repeat/echo: 1,200 B (30.0% of responses: 200 B echo, 400 B redelivered, 600 B uploaded-then-redownloaded). Manifest citations: 3; exact-head re-reads: 2.",
    "",
    "### Payload by pane",
    "",
    "| Pane | Reqs | Req B | Resp B | Redelivered B | Re-downloaded upload B |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    "| `pane-a` | 4 | 1,200 | 4,000 | 400 | 600 |",
    "",
    "### Payload by route",
    "",
    "| Route | Reqs | Req B | Resp B | Echo B | Redeliv B | Re-dl upload B | Citations | Top response fields |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    "| `GET /a\\|b` | 4 | 1,200 | 4,000 | 200 | 400 | 600 | 3 | `policy` (2,500 B), `events` (1,500 B) |",
    "",
    "### Exact-head re-reads",
    "",
    "| Pane | Route | Principal | Version | State hash | Extra reads |",
    "| --- | --- | --- | --- | --- | ---: |",
    "| `pane-a` | `GET /a\\|b` | `org:1\\|2` | 3\\|4 | `abc123` | 2 |",
    "",
    "### Repeated issuer stacks",
    "",
    "| Count | Route | Stack |",
    "| ---: | --- | --- |",
    "| 3 | `GET /a\\|b` | `foo\\|bar -> baz` |",
  ]);
});

test("formats zero-response payload audit without empty tables", () => {
  expect(
    formatPayloadAuditMarkdown("Empty", {
      requests: 0,
      requestBytes: 0,
      responseBytes: 0,
      echoBytes: 0,
      redeliveredBytes: 0,
      reDownloadedUploadBytes: 0,
      manifestCitations: 0,
      exactHeadRereadsCount: 0,
      byPane: [],
      byRoute: [],
      exactHeadRereads: [],
      topIssuers: [],
    }),
  ).toEqual([
    "",
    "## Empty",
    "",
    "0 requests, 0 B sent, 0 B received. Tracked wire repeat/echo: 0 B (0.0% of responses: 0 B echo, 0 B redelivered, 0 B uploaded-then-redownloaded). Manifest citations: 0; exact-head re-reads: 0.",
  ]);
});
