import { expect, test } from "bun:test";
import { loadLocalWasmTransport } from "@tearleads/core/bun";
import { envelopeSuite } from "./envelope";

test("the AES-GCM operations keep the names and counts the ledger recorded", async () => {
  const specs = await envelopeSuite.prepare({
    transport: await loadLocalWasmTransport(),
  });

  expect(
    specs
      .filter(({ group }) => group === "AES-256-GCM")
      .map(({ id, label, iterationsPerSample, activeBackend }) => [
        id,
        label,
        iterationsPerSample,
        activeBackend,
      ]),
  ).toEqual([
    ["envelope.aes-gcm-seal-4kb", "AES-256-GCM seal (4 KB)", 4500, "js"],
    ["envelope.aes-gcm-open-4kb", "AES-256-GCM open (4 KB)", 4500, "js"],
    ["envelope.aes-gcm-seal-1mb", "AES-256-GCM seal (1 MiB)", 180, "js"],
    ["envelope.aes-gcm-open-1mb", "AES-256-GCM open (1 MiB)", 180, "js"],
  ]);
});
