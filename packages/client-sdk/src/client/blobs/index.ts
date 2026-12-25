import type { BlobStore } from "../../data/blobs/blobContracts";
import { createBlobStore } from "../../data/blobs/createBlobStore";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { PreparedIdentityChange } from "../identity";

export type { ThumbnailBackfillPhase } from "./thumbnailBackfillMachine";
export {
  type AttachmentThumbnail,
  type ThumbnailBackend,
  type ThumbnailBackfillRunContext,
  Thumbnails,
} from "./thumbnails";

export type BlobStoreFactory = (namespace: string) => BlobStore;

export class Blobs {
  private readonly ephemeral: BlobStore = createMemoryBlobStore();
  private identityScoped = false;
  private readonly createIdentityStore: BlobStoreFactory;
  private currentStore: BlobStore;
  // Only explicit host switches invalidate prepared identity storage.
  private revision = 0;

  constructor(
    store?: BlobStore | undefined,
    createIdentityStore: BlobStoreFactory = createBlobStore,
  ) {
    this.createIdentityStore = createIdentityStore;
    this.currentStore = store ?? this.ephemeral;
  }

  get store(): BlobStore {
    return this.currentStore;
  }

  useEphemeralStore(): void {
    this.revision += 1;
    this.identityScoped = false;
    this.currentStore = this.ephemeral;
  }

  useIdentityNamespace(signingFingerprint: string): void {
    const store = this.createIdentityStore(signingFingerprint);
    this.revision += 1;
    this.identityScoped = true;
    this.currentStore = store;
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
    if (!this.identityScoped && this.currentStore !== this.ephemeral) {
      return { isCurrent, commit: () => undefined };
    }
    const store = signingFingerprint
      ? this.createIdentityStore(signingFingerprint)
      : this.ephemeral;
    return {
      isCurrent,
      commit: () => {
        this.identityScoped = signingFingerprint !== null;
        this.currentStore = store;
      },
    };
  }
}
