import type { SyncAccessHandleLike } from "./opfsSahPoolBlobPack";
import type {
  OpfsDirectoryHandleLike,
  OpfsFileHandleLike,
} from "./opfsSahPoolBlobStore";

export class MemorySyncFile {
  data = new Uint8Array(0);
  locked = false;
  failWritesAfterBytes: number | null = null;
  transientLockErrorsRemaining = 0;
  shortReadNext = false;
  createHandleAttempts = 0;
  hangCreatePromise: Promise<SyncAccessHandleLike> | null = null;

  createHandle(): SyncAccessHandleLike {
    if (this.transientLockErrorsRemaining > 0) {
      this.transientLockErrorsRemaining -= 1;
      const err = new Error("SyncAccessHandle busy");
      err.name = "NoModificationAllowedError";
      throw err;
    }
    if (this.locked) {
      const err = new Error("SyncAccessHandle already open");
      err.name = "NoModificationAllowedError";
      throw err;
    }
    this.locked = true;
    let handleClosed = false;
    const assertOpen = () => {
      if (handleClosed) {
        throw new Error("handle closed");
      }
    };
    return {
      close: () => {
        if (!handleClosed) {
          handleClosed = true;
          this.locked = false;
        }
      },
      flush: () => {
        assertOpen();
      },
      getSize: () => {
        assertOpen();
        return this.data.byteLength;
      },
      read: (view, opts) => {
        assertOpen();
        const at = opts?.at ?? 0;
        const target = new Uint8Array(
          view.buffer,
          view.byteOffset,
          view.byteLength,
        );
        const available = Math.max(0, this.data.byteLength - at);
        let toCopy = Math.min(target.byteLength, available);
        if (this.shortReadNext && toCopy > 0) {
          this.shortReadNext = false;
          toCopy -= 1;
        }
        target.set(this.data.subarray(at, at + toCopy), 0);
        return toCopy;
      },
      truncate: (newSize) => {
        assertOpen();
        if (newSize === this.data.byteLength) {
          return;
        }
        const next = new Uint8Array(newSize);
        next.set(
          this.data.subarray(0, Math.min(newSize, this.data.byteLength)),
        );
        this.data = next;
      },
      write: (view, opts) => {
        assertOpen();
        const at = opts?.at ?? 0;
        const src = new Uint8Array(
          view.buffer,
          view.byteOffset,
          view.byteLength,
        );
        const end = at + src.byteLength;
        if (
          this.failWritesAfterBytes !== null &&
          end > this.failWritesAfterBytes
        ) {
          throw new Error("QuotaExceededError");
        }
        if (end > this.data.byteLength) {
          const grown = new Uint8Array(end);
          grown.set(this.data);
          this.data = grown;
        }
        this.data.set(src, at);
        return src.byteLength;
      },
    };
  }
}

export class FakeOpfsDir implements OpfsDirectoryHandleLike {
  readonly dirs = new Map<string, FakeOpfsDir>();
  readonly files = new Map<string, MemorySyncFile>();

  async getDirectoryHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<FakeOpfsDir> {
    const existing = this.dirs.get(name);
    if (existing) {
      return existing;
    }
    if (!options?.create) {
      const err = new Error(`NotFound: ${name}`);
      err.name = "NotFoundError";
      throw err;
    }
    const created = new FakeOpfsDir();
    this.dirs.set(name, created);
    return created;
  }

  async getFileHandle(
    name: string,
    options?: { readonly create?: boolean },
  ): Promise<OpfsFileHandleLike> {
    let file = this.files.get(name);
    if (!file) {
      if (!options?.create) {
        const err = new Error(`NotFound: ${name}`);
        err.name = "NotFoundError";
        throw err;
      }
      file = new MemorySyncFile();
      this.files.set(name, file);
    }
    const resolved = file;
    return {
      async createSyncAccessHandle() {
        resolved.createHandleAttempts += 1;
        if (resolved.hangCreatePromise) {
          return resolved.hangCreatePromise;
        }
        return resolved.createHandle();
      },
    };
  }

  async removeEntry(name: string): Promise<void> {
    const dir = this.dirs.get(name);
    if (dir) {
      for (const file of dir.files.values()) {
        if (file.locked) {
          const err = new Error("cannot remove locked file");
          err.name = "NoModificationAllowedError";
          throw err;
        }
      }
      this.dirs.delete(name);
      return;
    }
    if (this.files.has(name)) {
      this.files.delete(name);
      return;
    }
    const err = new Error(`NotFound: ${name}`);
    err.name = "NotFoundError";
    throw err;
  }
}
