import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { realSqliteWasmBackend } from "./coLocatedEngine.testUtils";
import { postedCopy } from "./coLocatedRustEngine.testUtils";
import type { CoLocatedRustDedicatedWorker } from "./coLocatedRustEngineCoordinator";
import {
  createCoLocatedRustEngineWorkerHost,
  type createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
} from "./coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedSqliteDatabase,
} from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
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

/** The real engine in this process, behind the worker's message port. */
export class InProcessRustEngineWorker implements CoLocatedRustDedicatedWorker {
  terminated = false;
  private readonly host;
  private readonly detach: () => void;
  private readonly workerListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();
  private readonly hostMessageListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();
  private readonly errorListeners = new Set<(event: Event) => void>();

  constructor(
    wasmModule: WebAssembly.Module,
    backend: CoLocatedDatabaseBackend,
    blobs: ReturnType<typeof createInMemoryEngineBlobStore>,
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
        if (this.terminated) {
          return;
        }
        const message = postedCopy(posted, transfer);
        queueMicrotask(() => {
          if (!this.terminated) {
            const event = new MessageEvent("message", { data: message });
            for (const fn of this.hostMessageListeners) {
              fn(event);
            }
          }
        });
      },
      removeEventListener: (_type, listener) => {
        this.workerListeners.delete(listener);
      },
    });
  }

  addEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.hostMessageListeners.add(
        listener as (event: MessageEvent<unknown>) => void,
      );
    } else {
      this.errorListeners.add(listener as (event: Event) => void);
    }
  }

  /** The browser reports the worker as broken. Nothing more is answered. */
  crash(): void {
    this.terminated = true;
    for (const fn of [...this.errorListeners]) fn(new Event("error"));
  }

  removeEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.hostMessageListeners.delete(
        listener as (event: MessageEvent<unknown>) => void,
      );
    } else {
      this.errorListeners.delete(listener as (event: Event) => void);
    }
  }

  postMessage(
    posted: CoLocatedRustWorkerRequest,
    transfer?: Transferable[],
  ): void {
    if (this.terminated) {
      return;
    }
    const request = postedCopy(posted, transfer);
    queueMicrotask(() => {
      if (!this.terminated) {
        const event = new MessageEvent("message", { data: request });
        for (const fn of this.workerListeners) {
          fn(event);
        }
      }
    });
  }

  emitPushEvent(event: CoLocatedRustWorkerMessage): void {
    if (this.terminated) {
      return;
    }
    const msg = new MessageEvent("message", { data: event });
    for (const fn of this.hostMessageListeners) {
      fn(msg);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.detach();
    this.hostMessageListeners.clear();
    this.host.dispose();
  }
}
