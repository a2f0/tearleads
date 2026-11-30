import type { DocumentSearchSnippetSegment } from "@tearleads/client-sdk";
import { Fragment } from "react";
import "./SearchResults.css";

/**
 * Safely render highlighted search text segments using semantic `<mark>` tags
 * without ever injecting raw HTML.
 */
export function SearchHighlightedText(params: {
  readonly className?: string;
  readonly segments: ReadonlyArray<DocumentSearchSnippetSegment>;
}) {
  return (
    <span className={params.className}>
      {params.segments.map((segment, index) => (
        <Fragment key={`${index}-${segment.highlighted ? "h" : "p"}`}>
          {segment.highlighted ? <mark>{segment.text}</mark> : segment.text}
        </Fragment>
      ))}
    </span>
  );
}
