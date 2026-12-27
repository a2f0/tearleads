import { describe, expect, test } from "bun:test";
import { generateKemKeyPair } from "@tearleads/crypto";
import {
  createRootEngine,
  createTab,
  follow,
  OWN_ROOT,
  SIGNED_IN,
  settle,
} from "./engineSessionRoot.testUtils";

describe("bindEngineSessionRoot offline proof lookup", () => {
  test("pre-sign-in root lookup forwards rootSigningPublicKey for offline proof verification", async () => {
    const engine = createRootEngine();
    engine.setLocalRoot(OWN_ROOT);
    const tab = createTab();
    await tab.identity.setKeyPairs({
      encapsulationKeyPair: generateKemKeyPair(new Uint8Array(64).fill(5)),
      signingKeyPair: tab.identity.signingKeyPair,
    });
    await tab.identity.discardRootSecrets();
    follow(engine, tab);
    await settle();
    expect(engine.asked.at(-1)?.organizationId).toBeNull();
    expect(engine.asked.at(-1)?.ownerUserId).toBeNull();
    expect(typeof engine.asked.at(-1)?.rootSigningPublicKey).toBe("string");
    expect(
      (engine.asked.at(-1)?.rootSigningPublicKey ?? "").length,
    ).toBeGreaterThan(100);
    expect(tab.session.documentContainerId).toBe(OWN_ROOT);

    engine.verified.set("org-1", OWN_ROOT);
    tab.session.setContext(SIGNED_IN);
    await settle();
    expect(engine.asked.at(-1)?.organizationId).toBe("org-1");
    expect(engine.asked.at(-1)?.rootSigningPublicKey).toBeUndefined();
  });
});
