type Bytes = Uint8Array<ArrayBuffer>;

/** A directory of the browser's private file system, kept in memory. */
class FakeDirectory {
  readonly directories = new Map<string, FakeDirectory>();
  readonly files = new Map<string, Bytes>();

  async getDirectoryHandle(
    name: string,
    options?: FileSystemGetDirectoryOptions,
  ): Promise<FakeDirectory> {
    const directory =
      this.directories.get(name) ?? (options?.create && new FakeDirectory());
    if (!directory) {
      throw new DOMException("Directory not found", "NotFoundError");
    }
    this.directories.set(name, directory);
    return directory;
  }

  async getFileHandle(name: string, options?: FileSystemGetFileOptions) {
    const { files } = this;
    if (!files.has(name)) {
      if (!options?.create) {
        throw new DOMException("File not found", "NotFoundError");
      }
      // A browser creates the empty file here, not when it is written.
      files.set(name, new Uint8Array());
    }
    return {
      async createWritable() {
        let pending: Bytes = new Uint8Array();
        return {
          async abort() {},
          async close() {
            files.set(name, pending);
          },
          async write(chunk: Uint8Array) {
            const next = new Uint8Array(pending.byteLength + chunk.byteLength);
            next.set(pending);
            next.set(chunk, pending.byteLength);
            pending = next;
          },
        };
      },
      async getFile(): Promise<Blob> {
        const bytes = files.get(name);
        if (!bytes) {
          throw new DOMException("File not found", "NotFoundError");
        }
        return new Blob([bytes]);
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.directories.delete(name)) {
      throw new DOMException("Entry not found", "NotFoundError");
    }
  }
}

/**
 * Gives the page an empty private file system that a blob store can write to.
 * A test reads what was stored from `root`, and ends with `restore`.
 */
export function installFakeOpfs(): {
  readonly restore: () => void;
  readonly root: FakeDirectory;
} {
  const root = new FakeDirectory();
  const original = Object.getOwnPropertyDescriptor(navigator, "storage");
  Object.defineProperty(navigator, "storage", {
    configurable: true,
    value: { getDirectory: async () => root },
  });
  return {
    restore: () => {
      if (original) Object.defineProperty(navigator, "storage", original);
      else Reflect.deleteProperty(navigator, "storage");
    },
    root,
  };
}
