// Documents for tests: made from a peer seed, with text already committed.
import type { LoroDoc } from "loro-crdt";
import { createDocument } from "./document";

const held: LoroDoc[] = [];

/** Replaces the document's text in a commit of its own. */
export function commitText(document: LoroDoc, text: string): void {
  document.getText("text").update(text);
  document.commit();
}

/** A document that held each of the texts in turn. */
export async function testDocument(
  peerSeed: string,
  ...texts: string[]
): Promise<LoroDoc> {
  const document = await createDocument(peerSeed);
  held.push(document);
  for (const text of texts) commitText(document, text);
  return document;
}

/** For `afterEach`: frees every document that `testDocument` made. */
export function freeTestDocuments(): void {
  for (const document of held.splice(0)) document.free();
}
