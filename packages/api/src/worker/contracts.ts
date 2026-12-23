// RPC surfaces of the Durable Objects, declared without importing their
// implementations so the adapters that call them never depend on the Workers
// runtime modules (which would close an import cycle through the gateway).

/** The key/value operations the API uses, served by `KeyValueStore`. */
export interface KeyValueStoreRpc {
  del(key: string): void;
  expire(key: string, ttlSeconds: number): void;
  get(key: string): string | null;
  getdel(key: string): string | null;
  /** Atomically increments a fixed-window counter and returns the new count. */
  incrementWindow(key: string, windowSeconds: number): number;
  sadd(key: string, member: string): void;
  replaceKeepTtl(key: string, expected: string, value: string): boolean;
  set(key: string, value: string, ttlSeconds?: number): void;
  /** One page of members greater than `after`, in member order. */
  smembers(key: string, after: string | null): string[];
  srem(key: string, member: string): void;
}

/** The event bus surface of `RealtimeHub`. */
export interface RealtimeHubRpc {
  publish(message: string): Promise<void>;
}
