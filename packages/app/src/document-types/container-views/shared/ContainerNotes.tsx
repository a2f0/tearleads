import "./ContainerNotes.css";
import { useCallback, useMemo, useState } from "react";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { NoteDocumentApp } from "../../note/NoteDocumentApp";
import { SuppressDocumentFind } from "../../shared/find/DocumentFindScope";
import type { ContainerViewProps } from "./containerViewTypes";
import { useContainerViewResource } from "./useContainerViewResource";

const PAGE_SIZE = 5;

/** The container's notes as read-only previews; shared by every container view. */
export function ContainerNotes({
  containerId,
  documentQueries,
  revision,
  onOpenDocument,
}: Pick<
  ContainerViewProps,
  "containerId" | "documentQueries" | "onOpenDocument" | "revision"
>) {
  const [offset, setOffset] = useState(0);
  const identity = useMemo(() => ({}), [containerId, documentQueries, offset]);
  const load = useCallback(() => {
    void revision;
    return documentQueries.listContainerDocumentSidebarWindow({
      containerId,
      documentKind: "note",
      offset,
      limit: PAGE_SIZE,
    });
  }, [containerId, documentQueries, offset, revision]);
  const page = useContainerViewResource(load, identity);
  const data =
    page.status === "ready" || page.status === "refreshing" ? page.value : null;
  return (
    <section aria-label="Container notes" className="container-view-notes">
      <h3>Notes</h3>
      {page.status === "loading" ? (
        <MiniAppStatus>Loading notes…</MiniAppStatus>
      ) : null}
      {page.status === "failed" ? (
        <MiniAppStatus tone="error">{page.error}</MiniAppStatus>
      ) : null}
      {data !== null ? (
        <>
          {data.totalCount === 0 ? (
            <MiniAppStatus>No notes in this container.</MiniAppStatus>
          ) : null}
          {data.rows.map((note) => (
            <article key={note.localId} className="container-view-note">
              <MiniAppButton
                onClick={() => onOpenDocument(note.localId, containerId)}
              >
                Open {note.title || "note"}
              </MiniAppButton>
              <SuppressDocumentFind>
                <NoteDocumentApp
                  localId={note.localId}
                  documentId={note.documentId}
                  containerId={containerId}
                  readOnly
                />
              </SuppressDocumentFind>
            </article>
          ))}
          <nav aria-label="Note pages">
            <MiniAppButton
              disabled={offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              Previous notes
            </MiniAppButton>
            <span>{data.totalCount} notes</span>
            <MiniAppButton
              disabled={offset + PAGE_SIZE >= data.totalCount}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              Next notes
            </MiniAppButton>
          </nav>
        </>
      ) : null}
    </section>
  );
}
