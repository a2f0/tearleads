import type { BlobStore } from "../../data/blobs/blobContracts";
import { blobThumbnailNamespace } from "../../data/blobs/blobThumbnails";
import { createBlobStore } from "../../data/blobs/createBlobStore";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { PreparedIdentityChange } from "../identity";

export type { ThumbnailBackfillPhase } from "./thumbnailBackfillMachine";
export { Thumbnails } from "./thumbnails";

export type BlobStoreFactory = (namespace: string) => BlobStore;

interface BlobStorePair {
  readonly store: BlobStore;
  readonly thumbnailStore: BlobStore;
}

export class Blobs {
  private readonly ephemeral: BlobStorePair = {
    store: createMemoryBlobStore(),
    thumbnailStore: createMemoryBlobStore(),
  };
  private identityScoped = false;
  private readonly createIdentityStore: BlobStoreFactory;
  private stores: BlobStorePair;
  // Only explicit host switches invalidate prepared identity storage.
  private revision = 0;

  constructor(
    store?: BlobStore | undefined,
    createIdentityStore: BlobStoreFactory = createBlobStore,
  ) {
    this.createIdentityStore = createIdentityStore;
    // A host-supplied store also keeps the thumbnails, under their own keys,
    // so they last exactly as long as the attachments beside them.
    this.stores = store ? { store, thumbnailStore: store } : this.ephemeral;
  }

  get store(): BlobStore {
    return this.stores.store;
  }

  /** The identity's thumbnail cache, in its own namespace beside `store`. */
  get thumbnailStore(): BlobStore {
    return this.stores.thumbnailStore;
  }

  useEphemeralStore(): void {
    this.revision += 1;
    this.identityScoped = false;
    this.stores = this.ephemeral;
  }

  useIdentityNamespace(signingFingerprint: string): void {
    const stores = this.createIdentityStores(signingFingerprint);
    this.revision += 1;
    this.identityScoped = true;
    this.stores = stores;
  }

  updateIdentityNamespace(signingFingerprint: string | null): void {
    const prepared = this.prepareIdentityChange(signingFingerprint);
    this.revision += 1;
    prepared.commit();
  }

  /** @internal Prepare storage for the identity service; hosts use namespace methods. */
  prepareIdentityChange(
    signingFingerprint: string | null,
  ): PreparedIdentityChange {
    const revision = this.revision;
    const isCurrent = () => this.revision === revision;
    if (!this.identityScoped && this.stores.store !== this.ephemeral.store) {
      return { isCurrent, commit: () => undefined };
    }
    const stores = signingFingerprint
      ? this.createIdentityStores(signingFingerprint)
      : this.ephemeral;
    return {
      isCurrent,
      commit: () => {
        this.identityScoped = signingFingerprint !== null;
        this.stores = stores;
      },
    };
  }

  private createIdentityStores(signingFingerprint: string): BlobStorePair {
    return {
      store: this.createIdentityStore(signingFingerprint),
      thumbnailStore: this.createIdentityStore(
        blobThumbnailNamespace(signingFingerprint),
      ),
    };
  }
}
