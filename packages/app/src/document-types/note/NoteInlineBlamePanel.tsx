import { BlameProseView } from "../../components/attribution/BlameProseView";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../components/mini-app/MiniAppLayout";
import type { InlineBlameState } from "../shared/blame/inlineBlameMachine";
import { formatWriterLabel } from "../shared/blame/rowAttribution";
import "./NoteInlineBlamePanel.css";

const UNATTRIBUTED_LABEL = "Unattributed";
const UNATTRIBUTED_TITLE = "Not yet attributed (local or unsynced edit)";

export function NoteInlineBlamePanel(params: {
  readonly currentAuthorId: string | null;
  readonly displayNames?: ReadonlyMap<string, string> | undefined;
  readonly onClose: () => void;
  readonly state: InlineBlameState;
}) {
  const { currentAuthorId, displayNames, onClose, state } = params;
  const report =
    state.status === "ready" || state.status === "loading"
      ? state.report
      : null;
  const ranges = report?.textBlame?.ranges ?? null;

  return (
    <section aria-label="Note blame" className="note-inline-blame">
      <div className="note-inline-blame-header">
        <strong className="note-inline-blame-title">Blame</strong>
        <MiniAppButton onClick={onClose} type="button" variant="ghost">
          Close Blame
        </MiniAppButton>
      </div>
      <div className="note-inline-blame-body">
        {state.status === "error" ? (
          <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
        ) : state.status === "loading" && !report ? (
          <MiniAppStatus>Loading blame...</MiniAppStatus>
        ) : ranges && ranges.length > 0 ? (
          <BlameProseView
            ranges={ranges}
            renderWriterLabel={(writer) =>
              formatWriterLabel(
                writer.writerUserId,
                currentAuthorId,
                displayNames,
              ) ?? writer.writerUserId
            }
            renderWriterTitle={(writer) =>
              `${writer.writerUserId} · ${writer.writerKeyFingerprint}`
            }
            unattributedLabel={UNATTRIBUTED_LABEL}
            unattributedTitle={UNATTRIBUTED_TITLE}
          />
        ) : (
          <MiniAppStatus>No prose blame available for this note.</MiniAppStatus>
        )}
      </div>
    </section>
  );
}
