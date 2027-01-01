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

type SyncRpcFn<TReq, TRes> = (request: TReq) => TRes;
type AsyncRpcFn<TReq, TRes> = (request: TReq) => Promise<TRes>;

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

function callSyncRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
>(
  clients: Pick<EngineProtoClients, S>,
  service: S,
  method: M,
  request: RpcRequest<S, M>,
): RpcResponse<S, M> {
  const client = clients[service];
  const fn = Reflect.get(client, method) as SyncRpcFn<
    RpcRequest<S, M>,
    RpcResponse<S, M>
  >;
  return fn.call(client, request);
}

function callAsyncRpc<
  S extends EngineProtoServiceKey,
  M extends RpcMethodKey<S>,
>(
  clients: Pick<AsyncEngineProtoClients, S>,
  service: S,
  method: M,
  request: RpcRequest<S, M>,
): Promise<RpcResponse<S, M>> {
  const client = clients[service];
  const fn = Reflect.get(client, method) as AsyncRpcFn<
    RpcRequest<S, M>,
    RpcResponse<S, M>
  >;
  return fn.call(client, request);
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

export function createServiceRpcBinder<S extends EngineProtoServiceKey>(
  service: S,
) {
  return {
    bind<TMethods>() {
      return <const TEntries extends ServiceMethodEntries<S, TMethods>>(
        entries: TEntries & CheckedServiceEntries<S, TEntries>,
      ): ProtoMethodBindings<TMethods, S> => {
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(entries)) {
          const entry: unknown = Reflect.get(entries, key);
          result[key] = Array.isArray(entry)
            ? protoRpc(
                service,
                key as RpcMethodKey<S>,
                entry[0] as (
                  ...args: never[]
                ) => RpcRequest<S, RpcMethodKey<S>>,
                entry[1] as (
                  res: RpcResponse<S, RpcMethodKey<S>>,
                  args: never[],
                ) => unknown,
              )
            : entry;
        }
        return result as ProtoMethodBindings<TMethods, S>;
      };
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

export function bindSyncProtoMethods<
  TMethods,
  TServices extends EngineProtoServiceKey,
>(
  clients: Pick<EngineProtoClients, TServices>,
  bindings: ProtoMethodBindings<TMethods, TServices>,
): TMethods {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(bindings)) {
    const binding = Reflect.get(bindings, key) as ProtoMethodBinding<
      never[],
      unknown,
      TServices
    >;
    result[key] = binding.sync(clients);
  }
  return result as TMethods;
}

export function bindAsyncProtoMethods<
  TMethods,
  TServices extends EngineProtoServiceKey,
>(
  clients: Pick<AsyncEngineProtoClients, TServices>,
  bindings: ProtoMethodBindings<TMethods, TServices>,
): AsyncifyMethods<TMethods> {
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(bindings)) {
    const binding = Reflect.get(bindings, key) as ProtoMethodBinding<
      never[],
      unknown,
      TServices
    >;
    result[key] = binding.async(clients);
  }
  return result as AsyncifyMethods<TMethods>;
}
