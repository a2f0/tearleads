// Minimal in-memory OPFS implementation compatible with sqlite3.wasm's
// `installOpfsSAHPoolVfs` for deterministic persistent-storage tests.
class MemoryOpfsFile {
  bytes = new Uint8Array(0);
  openHandle = false;

  ensure(size: number): void {
    if (size > this.bytes.length) {
      const next = new Uint8Array(size);
      next.set(this.bytes);
      this.bytes = next;
    }
  }
}

class MemoryOpfsSyncHandle {
  private closed = false;

  constructor(private readonly file: MemoryOpfsFile) {}

  read(buffer: ArrayBufferView, options: { at?: number } = {}): number {
    const at = options.at ?? 0;
    const view = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength,
    );
    const end = Math.min(this.file.bytes.length, at + view.length);
    const count = Math.max(0, end - at);
    view.fill(0);
    if (count > 0) {
      view.set(this.file.bytes.subarray(at, at + count));
    }
    return count;
  }

  write(buffer: ArrayBufferView, options: { at?: number } = {}): number {
    const at = options.at ?? 0;
    const view = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength,
    );
    this.file.ensure(at + view.length);
    this.file.bytes.set(view, at);
    return view.length;
  }

  truncate(size: number): void {
    if (size <= this.file.bytes.length) {
      this.file.bytes = this.file.bytes.slice(0, size);
    } else {
      this.file.ensure(size);
    }
  }

  getSize(): number {
    return this.file.bytes.length;
  }

  flush(): void {}

  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.file.openHandle = false;
    }
  }
}

class MemoryOpfsFileHandle {
  readonly kind = "file";

  constructor(
    readonly name: string,
    readonly file: MemoryOpfsFile,
  ) {}

  async createSyncAccessHandle(): Promise<MemoryOpfsSyncHandle> {
    if (this.file.openHandle) {
      const error = new Error(
        "Access Handles cannot be created if there is another open Access Handle on the file.",
      );
      error.name = "NoModificationAllowedError";
      throw error;
    }
    this.file.openHandle = true;
    return new MemoryOpfsSyncHandle(this.file);
  }
}

class MemoryOpfsDirectoryHandle {
  readonly kind = "directory";
  readonly dirs = new Map<string, MemoryOpfsDirectoryHandle>();
  readonly files = new Map<string, MemoryOpfsFileHandle>();

  constructor(readonly name: string) {}

  async getDirectoryHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<MemoryOpfsDirectoryHandle> {
    let dir = this.dirs.get(name);
    if (!dir) {
      if (!options.create) {
        const error = new Error(`No directory ${name}`);
        error.name = "NotFoundError";
        throw error;
      }
      dir = new MemoryOpfsDirectoryHandle(name);
      this.dirs.set(name, dir);
    }
    return dir;
  }

  async getFileHandle(
    name: string,
    options: { create?: boolean } = {},
  ): Promise<MemoryOpfsFileHandle> {
    let file = this.files.get(name);
    if (!file) {
      if (!options.create) {
        const error = new Error(`No file ${name}`);
        error.name = "NotFoundError";
        throw error;
      }
      file = new MemoryOpfsFileHandle(name, new MemoryOpfsFile());
      this.files.set(name, file);
    }
    return file;
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
    this.dirs.delete(name);
  }

  async *entries(): AsyncGenerator<
    [string, MemoryOpfsDirectoryHandle | MemoryOpfsFileHandle]
  > {
    for (const entry of this.dirs) {
      yield entry;
    }
    for (const entry of this.files) {
      yield entry;
    }
  }

  [Symbol.asyncIterator](): AsyncGenerator<
    [string, MemoryOpfsDirectoryHandle | MemoryOpfsFileHandle]
  > {
    return this.entries();
  }
}

const OPFS_GLOBAL_KEYS = [
  "FileSystemHandle",
  "FileSystemDirectoryHandle",
  "FileSystemFileHandle",
  "navigator",
] as const;

export function installTestOpfs(): () => void {
  const saved = new Map(
    OPFS_GLOBAL_KEYS.map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  const root = new MemoryOpfsDirectoryHandle("");
  if (Reflect.get(globalThis, "FileSystemHandle") === undefined) {
    Reflect.set(globalThis, "FileSystemHandle", class FileSystemHandle {});
  }
  Reflect.set(
    globalThis,
    "FileSystemDirectoryHandle",
    MemoryOpfsDirectoryHandle,
  );
  Reflect.set(globalThis, "FileSystemFileHandle", MemoryOpfsFileHandle);
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { storage: { getDirectory: async () => root } },
    writable: true,
  });
  return () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    }
  };
}
