import { expect, test } from "bun:test";
import type { OrganizationDataUsage } from "@tearleads/client-sdk";
import { resolveDataUsageRefresh } from "./dataUsageRefreshState";

function usage(organizationId: string): OrganizationDataUsage {
  return {
    organizationId,
    blobs: { blobCount: 1, byteLength: 2 },
    documents: {
      breakdown: [],
      byteLength: 3,
      documentCount: 1,
      updateCount: 1,
    },
    totalByteLength: 5,
  };
}

test.each([
  {
    current: usage("org-1"),
    expected: { shouldReportMissing: true, value: null },
    localOnly: false,
    name: "treats remote null as an authoritative miss",
    next: null,
    organizationId: "org-1",
  },
  {
    current: usage("org-old"),
    expected: { shouldReportMissing: true, value: null },
    localOnly: false,
    name: "reports a cold remote miss without leaking another scope",
    next: null,
    organizationId: "org-new",
  },
  {
    current: null,
    expected: { shouldReportMissing: false, value: null },
    localOnly: true,
    name: "treats local-only null as non-authoritative",
    next: null,
    organizationId: "org-new",
  },
])(
  "usage refresh $name",
  ({ current, expected, localOnly, next, organizationId }) => {
    expect(
      resolveDataUsageRefresh({ current, localOnly, next, organizationId }),
    ).toEqual(expected);
  },
);

test("usage refresh retains the active value without an authoritative result", () => {
  const current = usage("org-1");
  expect(
    resolveDataUsageRefresh({
      current,
      localOnly: false,
      next: undefined,
      organizationId: "org-1",
    }),
  ).toEqual({ shouldReportMissing: false, value: current });
});
