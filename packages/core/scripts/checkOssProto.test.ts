import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findBillingImportViolations,
  verifyOssGeneratedTree,
} from "./checkOssProto";

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-check-oss-proto-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

describe("checkOssProto helpers", () => {
  test("findBillingImportViolations allows isolated commercial file and flags non-commercial imports", () => {
    withTempDir((dir) => {
      mkdirSync(join(dir, "generated/tearleads/engine/billing/v1"), {
        recursive: true,
      });
      writeFileSync(
        join(dir, "engineProtoBillingClients.ts"),
        'export * from "./generated/tearleads/engine/billing/v1/billing_client";\n',
      );
      writeFileSync(
        join(dir, "engineProtoClients.ts"),
        'export * from "./generated/tearleads/engine/v1/system_client";\n',
      );
      writeFileSync(
        join(dir, "engineProtoTransport.test.ts"),
        'import { createEngineBillingServiceClient } from "./engineProtoBillingClients";\n',
      );
      expect(findBillingImportViolations(dir)).toEqual([]);

      writeFileSync(
        join(dir, "leaked.ts"),
        'import { createEngineBillingServiceClient } from "./engineProtoBillingClients";\nexport { createEngineBillingServiceClient };\n',
      );
      writeFileSync(
        join(dir, "leakedProto.ts"),
        'import { ResolveBillingViewRequestSchema } from "./generated/tearleads/engine/billing/v1/billing_pb";\nexport { ResolveBillingViewRequestSchema };\n',
      );
      expect(findBillingImportViolations(dir)).toEqual([
        "leaked.ts",
        "leakedProto.ts",
      ]);
    });
  });

  test("verifyOssGeneratedTree passes on matching clean files and fails on billing leak or drift", () => {
    withTempDir((dir) => {
      const ossDir = join(dir, "oss");
      const committedDir = join(dir, "committed");
      mkdirSync(join(ossDir, "tearleads/engine/v1"), { recursive: true });
      mkdirSync(join(committedDir, "tearleads/engine/v1"), { recursive: true });
      mkdirSync(join(committedDir, "tearleads/engine/billing/v1"), {
        recursive: true,
      });

      const cleanSystem = "export const systemVersion = 1;\n";
      writeFileSync(
        join(ossDir, "tearleads/engine/v1/system_pb.ts"),
        cleanSystem,
      );
      writeFileSync(
        join(committedDir, "tearleads/engine/v1/system_pb.ts"),
        cleanSystem,
      );
      writeFileSync(
        join(committedDir, "tearleads/engine/billing/v1/billing_pb.ts"),
        "export const stripePlan = 'pro';\n",
      );

      expect(verifyOssGeneratedTree(ossDir, committedDir)).toEqual({
        checkedFiles: 1,
      });

      // Forbidden commercial term in OSS-generated file must fail.
      writeFileSync(
        join(ossDir, "tearleads/engine/v1/system_pb.ts"),
        "export const stripePlan = 'leak';\n",
      );
      expect(() => verifyOssGeneratedTree(ossDir, committedDir)).toThrow(
        /forbidden commercial term/i,
      );

      // Byte drift from committed non-billing file must fail.
      writeFileSync(
        join(ossDir, "tearleads/engine/v1/system_pb.ts"),
        "export const systemVersion = 2;\n",
      );
      expect(() => verifyOssGeneratedTree(ossDir, committedDir)).toThrow(
        /differs from committed/i,
      );

      // Emitted billing directory in OSS output must fail.
      writeFileSync(
        join(ossDir, "tearleads/engine/v1/system_pb.ts"),
        cleanSystem,
      );
      mkdirSync(join(ossDir, "tearleads/engine/billing/v1"), {
        recursive: true,
      });
      writeFileSync(
        join(ossDir, "tearleads/engine/billing/v1/billing_pb.ts"),
        "export const billing = 1;\n",
      );
      expect(() => verifyOssGeneratedTree(ossDir, committedDir)).toThrow(
        /commercial billing directory/i,
      );
    });
  });
});
