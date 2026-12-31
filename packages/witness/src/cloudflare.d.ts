// Minimal ambient declarations for the Cloudflare Workers runtime surface used
// by the C2SP witness Worker. The workspace compiles against Bun's globals, so
// only the Durable Object and ExecutionContext primitives are declared here.

declare module "cloudflare:workers" {
  abstract class DurableObject<Env = unknown> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
    fetch?(request: Request): Response | Promise<Response>;
  }

  export { DurableObject };
}

interface SqlStorageCursor<Row> extends Iterable<Row> {
  toArray(): Row[];
}

interface SqlStorage {
  exec<Row = Record<string, unknown>>(
    query: string,
    ...bindings: readonly (string | number | null)[]
  ): SqlStorageCursor<Row>;
}

interface DurableObjectStorage {
  readonly sql: SqlStorage;
}

interface DurableObjectState {
  readonly storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

interface DurableObjectId {
  toString(): string;
}

type DurableObjectRpcMethods<T> = {
  readonly [Key in keyof T as T[Key] extends (...args: never[]) => unknown
    ? Key
    : never]: T[Key] extends (...args: infer Args) => infer Result
    ? (...args: Args) => Promise<Awaited<Result>>
    : never;
};

type DurableObjectStub<T> = DurableObjectRpcMethods<T> & {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};

interface DurableObjectNamespace<T> {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub<T>;
}

interface ExecutionContext {
  readonly props: Record<string, unknown>;
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}
