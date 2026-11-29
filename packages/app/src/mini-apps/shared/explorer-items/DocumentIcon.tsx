import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { resolveDocumentIcon } from "./documentIcons";

// Renders a document's glyph: a valid custom bundled icon when assigned, or
// the document kind's default glyph otherwise.
export function DocumentIcon(params: {
  className?: string;
  documentKind: StoredDocumentKind;
  icon?: string | null | undefined;
  size?: number | undefined;
}) {
  const resolved = resolveDocumentIcon({
    documentKind: params.documentKind,
    icon: params.icon,
  });
  const Glyph = resolved.Component;

  return (
    <Glyph
      aria-hidden="true"
      className={params.className}
      data-icon={resolved.name}
      focusable="false"
      size={params.size ?? 16}
      weight="regular"
    />
  );
}
