import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CoLocatedRustDedicatedWorker } from "../coLocatedRustEngineCoordinator";
import {
  createCoLocatedRustEngineWorkerHost,
  type createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
} from "../coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedSqliteDatabase,
} from "../protocol";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import { postedCopy } from "./coLocatedRustEngine.testUtils";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

export async function compileEngineWasm(): Promise<WebAssembly.Module> {
  return WebAssembly.compile(new Uint8Array(await readFile(ENGINE_WASM_PATH)));
}

/**
 * One database that outlives the engine which opened it, as a file does: every
 * worker gets the same ChaCha20 handle.
 */
export function createSharedDatabaseBackend(): CoLocatedDatabaseBackend {
  let shared: CoLocatedSqliteDatabase | null = null;
  return {
    async open(options) {
      shared ??= await realSqliteWasmBackend.open({
        ...options,
        persistence: "memory",
      });
      return shared;
    },
    async close() {},
    async delete() {
      if (shared) {
        await realSqliteWasmBackend.delete(shared);
        shared = null;
      }
    },
  };
}

type MessageListener = (event: MessageEvent<unknown>) => void;

/** The real engine in this process, behind the worker's message port. */
export class InProcessRustEngineWorker implements CoLocatedRustDedicatedWorker {
  terminated = false;
  private readonly host;
  private readonly detach: () => void;
  private readonly workerListeners = new Set<MessageListener>();
  private readonly listeners = {
    error: new Set<MessageListener>(),
    message: new Set<MessageListener>(),
  };

  constructor(
    wasmModule: WebAssembly.Module,
    backend: CoLocatedDatabaseBackend,
    blobs: ReturnType<typeof createInMemoryEngineBlobStore>,
    onWorkerPostMessage?: (
      posted: CoLocatedRustWorkerMessage,
      transfer: Transferable[] | undefined,
    ) => void,
  ) {
    this.host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs,
      runtimePeerSeed: "coordinator-test-peer-seed",
      wasmModule,
    });
    this.detach = this.host.attach({
      addEventListener: (_type, listener) => {
        this.workerListeners.add(listener);
      },
      postMessage: (
        posted: CoLocatedRustWorkerMessage,
        transfer?: Transferable[],
      ) => {
        onWorkerPostMessage?.(posted, transfer);
        this.deliver(posted, transfer, this.listeners.message);
      },
      removeEventListener: (_type, listener) => {
        this.workerListeners.delete(listener);
      },
    });
  }

  /** Hands over a copy in a later turn, unless the worker has ended by then. */
  private deliver<T extends object>(
    posted: T,
    transfer: Transferable[] | undefined,
    listeners: ReadonlySet<MessageListener>,
  ): void {
    if (this.terminated) return;
    const data = postedCopy(posted, transfer);
    queueMicrotask(() => {
      if (this.terminated) return;
      const event = new MessageEvent("message", { data });
      for (const listener of listeners) listener(event);
    });
  }

  addEventListener(type: "error" | "message", listener: MessageListener): void {
    this.listeners[type].add(listener);
  }

  removeEventListener(
    type: "error" | "message",
    listener: MessageListener,
  ): void {
    this.listeners[type].delete(listener);
  }

  /** The browser reports the worker as broken. Nothing more is answered. */
  crash(): void {
    this.terminated = true;
    const event = new MessageEvent("error");
    for (const listener of [...this.listeners.error]) listener(event);
  }

  postMessage(
    posted: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void {
    this.deliver(posted, transfer, this.workerListeners);
  }

  emitPushEvent(data: CoLocatedRustWorkerMessage): void {
    if (this.terminated) return;
    const event = new MessageEvent("message", { data });
    for (const listener of this.listeners.message) listener(event);
  }

  terminate(): void {
    this.terminated = true;
    this.detach();
    this.listeners.message.clear();
    this.host.dispose();
  }
}
