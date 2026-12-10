/**
 * A decrypted KeePass database as plain records: no kdbxweb types, no
 * protected-value wrappers. Every secret is a plain string, so hold a value
 * only as long as the import that needs it.
 */
export interface KeepassDatabase {
  /** The database name from its metadata; blank when it has none. */
  readonly name: string;
  /** The root group. Its entries sit directly in the database. */
  readonly root: KeepassGroup;
  /** What was left out: the recycle bin and everything in it. */
  readonly skipped: KeepassSkipped;
}

export interface KeepassSkipped {
  readonly recycledEntries: number;
  readonly recycledGroups: number;
}

export interface KeepassGroup {
  /** The group's KeePass UUID, base64. */
  readonly id: string;
  readonly name: string;
  readonly groups: readonly KeepassGroup[];
  readonly entries: readonly KeepassEntry[];
}

export interface KeepassEntry {
  /** The entry's KeePass UUID, base64. */
  readonly id: string;
  readonly title: string;
  readonly username: string;
  readonly password: string;
  readonly url: string;
  readonly notes: string;
  readonly tags: readonly string[];
  /** ISO 8601, set only when the entry is marked to expire. */
  readonly expiresAt: string | null;
  readonly createdAt: string | null;
  readonly modifiedAt: string | null;
  /** String fields beyond the five standard ones, in file order. */
  readonly customFields: readonly KeepassCustomField[];
  readonly attachments: readonly KeepassAttachment[];
  /** Earlier versions KeePass kept of this entry. */
  readonly historyCount: number;
}

export interface KeepassCustomField {
  readonly name: string;
  readonly value: string;
  /** KeePass's "protect in memory" flag: the UI masks the value. */
  readonly protected: boolean;
}

export interface KeepassAttachment {
  readonly name: string;
  readonly byteLength: number;
}

export interface KeepassCredentials {
  readonly password?: string | undefined;
  /** The key file's bytes, in any format KeePass accepts. */
  readonly keyFile?: Uint8Array | undefined;
}

/**
 * What `writeKeepassDatabase` writes: a group, its entries, and its child
 * groups. A group or entry gets a new KeePass UUID unless it names one to
 * keep; one that is not a UUID, or that an earlier group or entry kept, is
 * replaced with a new one.
 */
export interface KeepassOutputGroup {
  /** A KeePass UUID (base64) to keep, so a later export merges into this. */
  readonly id?: string | undefined;
  readonly name: string;
  readonly groups: readonly KeepassOutputGroup[];
  readonly entries: readonly KeepassOutputEntry[];
}

export interface KeepassOutputEntry {
  /**
   * A KeePass UUID (base64) to keep, such as the one an imported entry had,
   * so KeePass can merge the entry back into its original.
   */
  readonly id?: string | undefined;
  readonly title: string;
  readonly username: string;
  readonly password: string;
  readonly url: string;
  readonly notes: string;
  readonly tags: readonly string[];
  /**
   * ISO 8601; the entry expires only when this is set. A value that is not a
   * time stops the write.
   */
  readonly expiresAt: string | null;
  /**
   * ISO 8601; the time of writing when null or not a time. Also the time the
   * entry was last moved, so a merge leaves it in the group it already has.
   */
  readonly createdAt: string | null;
  /** String fields beyond the five standard ones, in order. */
  readonly customFields: readonly KeepassCustomField[];
}
