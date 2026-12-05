import accessGlossary from "../../../docs/glossary/access.md?raw";
import contentGlossary from "../../../docs/glossary/content.md?raw";
import keysGlossary from "../../../docs/glossary/keys.md?raw";
import principalsGlossary from "../../../docs/glossary/principals.md?raw";
import syncGlossary from "../../../docs/glossary/sync.md?raw";
import type { GlossaryPage } from "./apiReference/richText";
import { docForSlug, docPath } from "./technicalDocs";

/**
 * The glossary's topic pages, read at build time (packages/website/turbo.json
 * declares them as inputs), so the generated references can link the terms
 * they mention to the published glossary.
 */
export const glossaryPages: readonly GlossaryPage[] = [
  { path: docPath(docForSlug("glossary/access")), markdown: accessGlossary },
  { path: docPath(docForSlug("glossary/keys")), markdown: keysGlossary },
  { path: docPath(docForSlug("glossary/content")), markdown: contentGlossary },
  {
    path: docPath(docForSlug("glossary/principals")),
    markdown: principalsGlossary,
  },
  { path: docPath(docForSlug("glossary/sync")), markdown: syncGlossary },
];
