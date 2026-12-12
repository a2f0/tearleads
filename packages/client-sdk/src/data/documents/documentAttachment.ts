/** One file a document records: its slot, name, type, size, and digest. */
export interface DocumentAttachment {
  contentSha256: string;
  slotId: string;
  name: string;
  byteLength: number;
  mimeType: string | null;
}
