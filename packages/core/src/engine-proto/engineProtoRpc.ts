import type { AsyncifyMethods } from "../transport";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";

export function zeroizeBuffers(buffers: ReadonlyArray<Uint8Array>): void {
  for (const buf of buffers) {
    buf.fill(0);
  }
}

type AsyncClientsShape = {
  readonly [S in keyof EngineProtoClients]: AsyncifyMethods<
    EngineProtoClients[S]
  >;
};

/**
 * Service keys on `EngineProtoClients`, gated at compile time so any mismatch
 * between generated sync and async service clients collapses this type to
 * `never`.
 */
type EngineProtoServiceKey = AsyncEngineProtoClients extends AsyncClientsShape
  ? keyof EngineProtoClients
  : never;

type RpcMethodKey<S extends EngineProtoServiceKey> =
  keyof EngineProtoClients[S];

type RpcRequest<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
> = EngineProtoClients[S][M] extends (request?: infer Req) => unknown
  ? Req
  : never;

type RpcResponse<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
> = EngineProtoClients[S][M] extends (request?: never) => infer Res
  ? Res
  : never;

interface SecretBuiltRequest<TReq> {
  readonly request: TReq;
  readonly secrets: Uint8Array[];
}

/**
 * Paired sync and async factories for one engine method requiring only the
 * `TServices` subset of `EngineProtoClients` / `AsyncEngineProtoClients`.
 */
interface ProtoMethodBinding<
  TArgs extends readonly unknown[],
  TOut,
  TServices extends EngineProtoServiceKey = EngineProtoServiceKey,
> {
  readonly async: (
    clients: Pick<AsyncEngineProtoClients, TServices>,
  ) => (...args: TArgs) => Promise<TOut>;
  readonly sync: (
    clients: Pick<EngineProtoClients, TServices>,
  ) => (...args: TArgs) => TOut;
}

export type ProtoMethodBindings<
  TMethods,
  TServices extends EngineProtoServiceKey = EngineProtoServiceKey,
> = {
  readonly [K in keyof TMethods]: TMethods[K] extends (
    ...args: infer TArgs
  ) => infer TOut
    ? ProtoMethodBinding<TArgs, TOut, TServices>
    : never;
};

type ServiceMethodEntry<
  S extends EngineProtoServiceKey,
  K extends PropertyKey,
  TArgs extends readonly unknown[],
  TOut,
> =
  | ProtoMethodBinding<TArgs, TOut, S>
  | (K extends RpcMethodKey<S>
      ? readonly [
          build: (...args: TArgs) => RpcRequest<S, K>,
          map: (res: RpcResponse<S, K>, args: NoInfer<TArgs>) => TOut,
        ]
      : never);

type ExactRequest<TActual, TExpected> = TActual extends TExpected
  ? Exclude<keyof TActual, keyof NonNullable<TExpected>> extends never
    ? TActual
    : NonNullable<TExpected> &
        Record<Exclude<keyof TActual, keyof NonNullable<TExpected>>, never>
  : TExpected;

type CheckedServiceEntries<S extends EngineProtoServiceKey, TEntries> = {
  readonly [K in keyof TEntries]: K extends RpcMethodKey<S>
    ? TEntries[K] extends readonly [
        build: (...args: infer TArgs) => infer TActual,
        map: infer TMap,
      ]
      ? readonly [
          build: (...args: TArgs) => ExactRequest<TActual, RpcRequest<S, K>>,
          map: TMap,
        ]
      : TEntries[K]
    : TEntries[K];
};

type ServiceMethodEntries<S extends EngineProtoServiceKey, TMethods> = {
  readonly [K in keyof TMethods]: TMethods[K] extends (
    ...args: infer TArgs
  ) => infer TOut
    ? ServiceMethodEntry<S, K, TArgs, TOut>
    : never;
};

interface RuntimeMethodBinding {
  readonly async: (clients: object) => (...args: never[]) => Promise<unknown>;
  readonly sync: (clients: object) => (...args: never[]) => unknown;
}

type RuntimeMethodTuple = readonly [
  (...args: readonly unknown[]) => unknown,
  (res: unknown, args: readonly unknown[]) => unknown,
];

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isRuntimeMethodTuple(entry: unknown): entry is RuntimeMethodTuple {
  return (
    Array.isArray(entry) &&
    entry.length === 2 &&
    typeof entry[0] === "function" &&
    typeof entry[1] === "function"
  );
}

function isRuntimeMethodBinding(entry: unknown): entry is RuntimeMethodBinding {
  return (
    isObject(entry) &&
    typeof Reflect.get(entry, "sync") === "function" &&
    typeof Reflect.get(entry, "async") === "function"
  );
}

function invokeClientRpc(
  clients: object,
  service: string,
  method: PropertyKey,
  request: unknown,
): unknown {
  const client: unknown = Reflect.get(clients, service);
  if (!isObject(client)) {
    throw new TypeError(`Missing proto RPC service client: ${service}`);
  }
  const fn: unknown = Reflect.get(client, method);
  if (typeof fn !== "function") {
    throw new TypeError(
      `Missing proto RPC method: ${service}.${String(method)}`,
    );
  }
  return Reflect.apply(fn, client, [request]);
}

function callSyncRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
>(
  clients: Pick<EngineProtoClients, S>,
  service: S,
  method: M,
  request: RpcRequest<S, M>,
): RpcResponse<S, M>;
function callSyncRpc(
  clients: object,
  service: string,
  method: PropertyKey,
  request: unknown,
): unknown {
  return invokeClientRpc(clients, service, method, request);
}

function callAsyncRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
>(
  clients: Pick<AsyncEngineProtoClients, S>,
  service: S,
  method: M,
  request: RpcRequest<S, M>,
): Promise<RpcResponse<S, M>>;
async function callAsyncRpc(
  clients: object,
  service: string,
  method: PropertyKey,
  request: unknown,
): Promise<unknown> {
  return await invokeClientRpc(clients, service, method, request);
}

function createRuntimeRpcBinding(
  service: string,
  method: PropertyKey,
  build: (...args: readonly unknown[]) => unknown,
  map: (res: unknown, args: readonly unknown[]) => unknown,
): RuntimeMethodBinding {
  return {
    async(clients) {
      return async (...args) =>
        map(
          await invokeClientRpc(clients, service, method, build(...args)),
          args,
        );
    },
    sync(clients) {
      return (...args) =>
        map(invokeClientRpc(clients, service, method, build(...args)), args);
    },
  };
}

function protoRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
  TArgs extends readonly unknown[],
  TOut,
>(
  service: S,
  method: M,
  build: (...args: TArgs) => RpcRequest<S, M>,
  map: (res: RpcResponse<S, M>, args: NoInfer<TArgs>) => TOut,
): ProtoMethodBinding<TArgs, TOut, S> {
  return {
    async(clients) {
      return async (...args) =>
        map(await callAsyncRpc(clients, service, method, build(...args)), args);
    },
    sync(clients) {
      return (...args) =>
        map(callSyncRpc(clients, service, method, build(...args)), args);
    },
  };
}

function protoSecretRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
  TArgs extends readonly unknown[],
  TOut,
>(
  service: S,
  method: M,
  build: (...args: TArgs) => SecretBuiltRequest<RpcRequest<S, M>>,
  map: (res: RpcResponse<S, M>, args: NoInfer<TArgs>) => TOut,
): ProtoMethodBinding<TArgs, TOut, S> {
  return {
    async(clients) {
      return async (...args) => {
        const built = build(...args);
        try {
          return map(
            await callAsyncRpc(clients, service, method, built.request),
            args,
          );
        } finally {
          zeroizeBuffers(built.secrets);
        }
      };
    },
    sync(clients) {
      return (...args) => {
        const built = build(...args);
        try {
          return map(
            callSyncRpc(clients, service, method, built.request),
            args,
          );
        } finally {
          zeroizeBuffers(built.secrets);
        }
      };
    },
  };
}

function resolveServiceBindings<S extends EngineProtoServiceKey, TMethods>(
  service: S,
  entries: ServiceMethodEntries<S, TMethods>,
): ProtoMethodBindings<TMethods, S>;
function resolveServiceBindings(
  service: string,
  entries: object,
): Record<string, RuntimeMethodBinding> {
  const result: Record<string, RuntimeMethodBinding> = {};
  for (const key of Object.keys(entries)) {
    const entry: unknown = Reflect.get(entries, key);
    if (isRuntimeMethodTuple(entry)) {
      result[key] = createRuntimeRpcBinding(service, key, entry[0], entry[1]);
    } else if (isRuntimeMethodBinding(entry)) {
      result[key] = entry;
    } else {
      throw new TypeError(`Invalid proto method entry for ${service}.${key}`);
    }
  }
  return result;
}

export function createServiceRpcBinder<S extends EngineProtoServiceKey>(
  service: S,
) {
  return {
    bind<TMethods>() {
      return <const TEntries extends ServiceMethodEntries<S, TMethods>>(
        entries: TEntries & CheckedServiceEntries<S, TEntries>,
      ): ProtoMethodBindings<TMethods, S> =>
        resolveServiceBindings<S, TMethods>(service, entries);
    },
    rpc<
      M extends RpcMethodKey<S>,
      TArgs extends readonly unknown[],
      TOut,
      TReq extends RpcRequest<S, M>,
    >(
      method: M,
      build: (...args: TArgs) => TReq & ExactRequest<TReq, RpcRequest<S, M>>,
      map: (res: RpcResponse<S, M>, args: NoInfer<TArgs>) => TOut,
    ): ProtoMethodBinding<TArgs, TOut, S> {
      return protoRpc(service, method, build, map);
    },
    secretRpc<
      M extends RpcMethodKey<S>,
      TArgs extends readonly unknown[],
      TOut,
      TReq extends RpcRequest<S, M>,
    >(
      method: M,
      build: (
        ...args: TArgs
      ) => SecretBuiltRequest<TReq & ExactRequest<TReq, RpcRequest<S, M>>>,
      map: (res: RpcResponse<S, M>, args: NoInfer<TArgs>) => TOut,
    ): ProtoMethodBinding<TArgs, TOut, S> {
      return protoSecretRpc(service, method, build, map);
    },
  };
}

function bindProtoMode(
  clients: object,
  bindings: object,
  mode: "sync" | "async",
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(bindings)) {
    const entry: unknown = Reflect.get(bindings, key);
    if (!isRuntimeMethodBinding(entry)) {
      throw new TypeError(`Invalid proto method binding for ${key}`);
    }
    result[key] = mode === "sync" ? entry.sync(clients) : entry.async(clients);
  }
  return result;
}

export function bindSyncProtoMethods<
  TMethods extends object,
  TServices extends EngineProtoServiceKey,
>(
  clients: Pick<EngineProtoClients, TServices>,
  bindings: ProtoMethodBindings<TMethods, TServices>,
): TMethods;
export function bindSyncProtoMethods(
  clients: object,
  bindings: object,
): Record<string, unknown> {
  return bindProtoMode(clients, bindings, "sync");
}

export function bindAsyncProtoMethods<
  TMethods extends object,
  TServices extends EngineProtoServiceKey,
>(
  clients: Pick<AsyncEngineProtoClients, TServices>,
  bindings: ProtoMethodBindings<TMethods, TServices>,
): AsyncifyMethods<TMethods>;
export function bindAsyncProtoMethods(
  clients: object,
  bindings: object,
): Record<string, unknown> {
  return bindProtoMode(clients, bindings, "async");
}
