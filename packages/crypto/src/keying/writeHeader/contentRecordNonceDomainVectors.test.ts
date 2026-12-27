import { test } from "bun:test";
import { expectSingleOpVectorFile } from "../containerKek/containerKekScenario.testFixtures";
import { computeContentRecordNonceDomainHash } from "./writeHeader";
import { defaultVectorNonceDomain } from "./writeHeaderScenario.testFixtures";
import type { ContentRecordNonceDomain } from "./writeHeaderTypes";

const domain = defaultVectorNonceDomain({
  contentKeyEpoch: 3,
  contentRecordId: "123e4567-e89b-42d3-a456-426614174000",
});

const DOMAINS: readonly (readonly [string, unknown])[] = [
  ["a document's domain", domain],
  ["a blob's domain", { ...domain, objectKind: "blob" }],
  [
    "a domain with its keys in another order",
    Object.fromEntries(Object.entries(domain).reverse()),
  ],
  [
    "a domain with an uppercase record id",
    { ...domain, contentRecordId: domain.contentRecordId.toUpperCase() },
  ],
  [
    "a domain with ids of other scripts",
    { ...domain, organizationId: "\u00e9\u{1f600}", objectId: "\ue000" },
  ],
  ["a domain with an extra key", { ...domain, extra: 1 }],
  ["a domain with an undefined extra key", { ...domain, extra: undefined }],
  [
    "two ids with lone surrogates",
    { ...domain, organizationId: "o\ud800", objectId: "d\udc00" },
  ],
  ["nothing", undefined],
  ["null", null],
  ["an array", [domain]],
  ["a string", "domain"],
];

test("the nonce domain hash answers as its recorded vectors say", async () => {
  await expectSingleOpVectorFile<ContentRecordNonceDomain>({
    file: "document/content_record_nonce_domain.jsonl",
    header: [
      "computeContentRecordNonceDomainHash.",
      "Recorded from packages/crypto/src/keying/writeHeader/writeHeader.ts at",
      "98a7dfc60, before the core replaced it, under Bun 1.4.3.",
    ],
    op: "contentRecordNonceDomainHash",
    argument: "domain",
    samples: DOMAINS,
    probeBase: domain,
    run: computeContentRecordNonceDomainHash,
  });
});
