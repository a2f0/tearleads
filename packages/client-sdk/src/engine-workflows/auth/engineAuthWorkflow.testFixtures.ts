import { createHash } from "node:crypto";
import {
  generateKemSeedAndKeyPair,
  generateSigningKeyPair,
} from "@tearleads/crypto";
import { quietLogger } from "../../../test/helpers/data/clientTestSupport";
import { createEngineRuntimeShell } from "../../client/runtime/engineRuntimeShell";
import type { EngineClientCommand, EngineWasmSyncStatus } from "../../engine";

const API_BASE_URL = "https://api.example.test";
const PERSONAL = "org-own";
const ALICE = "alice";

export const CONNECTED = {
  authenticated: true,
  lifecycle: "active",
  organizationMemberships: [],
  organizationMembershipsRevision: "r1",
  pendingAttachmentSyncs: [],
  pendingDocumentSyncs: [],
  pendingHttpRequestId: null,
  realtimeState: "acknowledged",
} as unknown as EngineWasmSyncStatus;

export function answerTestOpenIdentity(
  command: Extract<EngineClientCommand, { readonly method: "openIdentity" }>,
) {
  return {
    kind: "identityOpened" as const,
    result: {
      encapsulationFingerprint: createHash("sha256")
        .update(command.keyPairs.encapsulationPublicKey)
        .digest("hex"),
      signingFingerprint: createHash("sha256")
        .update(command.keyPairs.signingPublicKey)
        .digest("hex"),
    },
  };
}

export const cleanups: Array<() => void> = [];
export function cleanUp() {
  for (const cleanup of cleanups.splice(0)) cleanup();
}

export function signedIn() {
  const tearleads = createEngineRuntimeShell({
    apiBaseUrl: API_BASE_URL,
    identity: {
      encapsulationKeyPair: generateKemSeedAndKeyPair(),
      signingKeyPair: generateSigningKeyPair(new Uint8Array(32).fill(7)),
    },
    logger: quietLogger,
  });
  tearleads.session.setContext({
    authToken: "token",
    defaultOrganizationId: PERSONAL,
    isAuthenticated: true,
    organizationId: PERSONAL,
    userId: ALICE,
  });
  cleanups.push(() => tearleads.dispose());
  return tearleads;
}
