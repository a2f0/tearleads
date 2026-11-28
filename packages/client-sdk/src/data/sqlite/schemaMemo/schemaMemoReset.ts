const SCHEMA_RESET_CHANNEL_NAME = "tearleads-sqlite-schema-reset";
const SCHEMA_RESET_MESSAGE_TYPE = "schema-reset";
const SHARED_REGISTRY_SYMBOL = Symbol.for(
  "tearleads.sqlite.schemaMemoReset.v1",
);

type ResetConnectionFn = (connection: object) => void;

interface SharedSchemaMemoResetRegistry {
  readonly channelsByCtor: WeakMap<typeof BroadcastChannel, BroadcastChannel>;
  readonly resetters: Set<() => void>;
}

function isSharedSchemaMemoResetRegistry(
  value: unknown,
): value is SharedSchemaMemoResetRegistry {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return (
    Reflect.get(value, "channelsByCtor") instanceof WeakMap &&
    Reflect.get(value, "resetters") instanceof Set
  );
}

function getSharedRegistry(): SharedSchemaMemoResetRegistry {
  const existing: unknown = Reflect.get(globalThis, SHARED_REGISTRY_SYMBOL);
  if (isSharedSchemaMemoResetRegistry(existing)) {
    return existing;
  }
  const created: SharedSchemaMemoResetRegistry = {
    channelsByCtor: new WeakMap(),
    resetters: new Set(),
  };
  Reflect.set(globalThis, SHARED_REGISTRY_SYMBOL, created);
  return created;
}

const registeredConnections = new WeakSet<object>();
const liveConnectionRefs = new Set<WeakRef<object>>();
const connectionRegistry =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<WeakRef<object>>((ref) => {
        liveConnectionRefs.delete(ref);
      })
    : null;

let activeResetConnection: ResetConnectionFn | null = null;
let moduleResetterRegistered = false;

function isSchemaResetMessage(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Reflect.get(value, "type") === SCHEMA_RESET_MESSAGE_TYPE
  );
}

function unrefChannel(channel: BroadcastChannel): void {
  const unref = Reflect.get(channel, "unref");
  if (typeof unref === "function") {
    Reflect.apply(unref, channel, []);
  }
}

function resetModuleConnections(): void {
  if (!activeResetConnection) {
    return;
  }
  for (const ref of liveConnectionRefs) {
    const connection = ref.deref();
    if (!connection) {
      liveConnectionRefs.delete(ref);
      continue;
    }
    activeResetConnection(connection);
  }
}

function resetAllLocalRealms(): void {
  for (const resetter of getSharedRegistry().resetters) {
    resetter();
  }
}

function ensureModuleResetter(resetConnection: ResetConnectionFn): void {
  activeResetConnection = resetConnection;
  if (!moduleResetterRegistered) {
    getSharedRegistry().resetters.add(resetModuleConnections);
    moduleResetterRegistered = true;
  }
}

function ensureSchemaResetChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel !== "function") {
    return null;
  }
  const ChannelCtor = BroadcastChannel;
  const registry = getSharedRegistry();
  const existing = registry.channelsByCtor.get(ChannelCtor);
  if (existing) {
    return existing;
  }
  try {
    const channel = new ChannelCtor(SCHEMA_RESET_CHANNEL_NAME);
    unrefChannel(channel);
    channel.addEventListener("message", (event) => {
      if (isSchemaResetMessage(event.data)) {
        resetAllLocalRealms();
      }
    });
    registry.channelsByCtor.set(ChannelCtor, channel);
    return channel;
  } catch {
    return null;
  }
}

export function registerSchemaMemoConnection(
  connection: object,
  resetConnection: ResetConnectionFn,
): void {
  ensureModuleResetter(resetConnection);
  if (registeredConnections.has(connection)) {
    return;
  }
  registeredConnections.add(connection);
  if (typeof WeakRef === "function") {
    const ref = new WeakRef(connection);
    liveConnectionRefs.add(ref);
    connectionRegistry?.register(connection, ref);
  }
  ensureSchemaResetChannel();
}

export function broadcastSchemaMemoReset(
  resetConnection: ResetConnectionFn,
): void {
  ensureModuleResetter(resetConnection);
  resetAllLocalRealms();
  const channel = ensureSchemaResetChannel();
  if (!channel) {
    return;
  }
  try {
    channel.postMessage({ type: SCHEMA_RESET_MESSAGE_TYPE });
  } catch {
    // Best effort: every live connection in this realm was already reset above.
  }
}
