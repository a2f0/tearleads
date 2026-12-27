import {
  createEngineClient,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransportPushHandlers,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  createIdentitySeedPhrase,
  generateIdentityKeyPairsFromSeedPhrase,
} from "@tearleads/crypto";
import {
  createTestTearleads,
  makeBaseSyncStatus,
} from "../engineIntegrationHarness";

export function createAuthenticatedEngineTearleads() {
  return createTestTearleads({
    authenticated: true,
    organizationId: "org-1",
    userId: "user-1",
  });
}

export async function switchToFreshIdentity(
  tearleads: Tearleads,
): Promise<void> {
  const seedPhrase = createIdentitySeedPhrase();
  await tearleads.identity.setKeyPairs({
    ...generateIdentityKeyPairsFromSeedPhrase(seedPhrase),
    seedPhrase,
  });
}

export function createDeferredRemoteAuthClient(options: {
  readonly buildWorkflowResult: (input: {
    readonly operation: string;
    readonly requestId: number;
  }) => Record<string, unknown>;
  readonly initialRequestId?: number;
  readonly onOtherCommand?: (
    command: EngineClientCommand,
  ) => Promise<EngineClientCommandResult> | EngineClientCommandResult;
}): {
  readonly client: EngineClient;
  readonly release: () => void;
} {
  const pushRef: { current: EngineTransportPushHandlers | null } = {
    current: null,
  };
  const releaseRef: { current: (() => void) | null } = { current: null };
  let nextRequestId = options.initialRequestId ?? 300;

  const client = createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method === "remoteAuthWorkflow") {
        const requestId = ++nextRequestId;
        const { operation } = command.input;
        releaseRef.current = () => {
          pushRef.current?.onSyncStatus?.(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                data: options.buildWorkflowResult({ operation, requestId }),
                kind: "remoteAuthWorkflow",
                ok: true,
                operation,
                requestId,
              },
              pendingHttpRequestId: null,
            }),
          );
        };
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: requestId }),
        };
      }
      if (options.onOtherCommand) {
        return await options.onOtherCommand(command);
      }
      return { kind: "closed" };
    },
    subscribePushEvents(handlers) {
      pushRef.current = handlers;
      return () => {
        pushRef.current = null;
      };
    },
  });

  return {
    client,
    release: () => {
      releaseRef.current?.();
    },
  };
}
