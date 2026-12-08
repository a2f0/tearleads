import { getRustDocumentProjectorClient } from "../../utils/rustViewModels";

// What a file holds, for the files a document imports or attaches, backed by
// `tearleads-viewmodels`. A file manager often hands over a file with no type,
// or the generic binary type, so a known extension stands in for the declared
// type in that case.

/**
 * The file's declared type, or, when it declares none or only the generic
 * binary type, the type its extension names; blank when neither tells.
 */
export function inferFileMimeType(file: Pick<File, "name" | "type">): string {
  return getRustDocumentProjectorClient().inferFileMimeType({
    declaredMimeType: file.type,
    fileName: file.name,
  }).inferredMimeType;
}
