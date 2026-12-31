import type { DocumentFieldBlame } from "@tearleads/client-sdk";
import { createContext, useContext } from "react";
import { humanizeBlameFieldKey } from "../../../components/attribution/BlameProseView";
import {
  MiniAppButton,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../components/mini-app/MiniAppTable";
import type { InlineBlameState } from "../blame/inlineBlameMachine";
import { formatWriterLabel } from "../blame/rowAttribution";
import "./StructuredDocumentBlame.css";

export interface ResolvedFieldBlameBadge {
  readonly label: string;
  readonly title: string;
}

export interface StructuredDocumentBlameContextValue {
  readonly active: boolean;
  readonly resolveFieldWriter: (
    fieldKey: string | undefined,
  ) => ResolvedFieldBlameBadge | null;
}

const INACTIVE_BLAME_CONTEXT: StructuredDocumentBlameContextValue = {
  active: false,
  resolveFieldWriter: () => null,
};

export const StructuredDocumentBlameContext =
  createContext<StructuredDocumentBlameContextValue>(INACTIVE_BLAME_CONTEXT);

export function useStructuredDocumentBlameContext(): StructuredDocumentBlameContextValue {
  return useContext(StructuredDocumentBlameContext);
}

function formatFieldBadge(
  entry: DocumentFieldBlame,
  currentAuthorId: string | null,
  displayNames?: ReadonlyMap<string, string> | undefined,
): ResolvedFieldBlameBadge {
  if (!entry.writerUserId || !entry.writerKeyFingerprint) {
    return {
      label: "Unattributed",
      title: "Not yet attributed (local or unsynced edit)",
    };
  }
  const who =
    formatWriterLabel(entry.writerUserId, currentAuthorId, displayNames) ??
    entry.writerUserId;
  return {
    label: `Set by ${who}`,
    title: `${entry.writerUserId} · ${entry.writerKeyFingerprint}`,
  };
}

export function buildStructuredDocumentBlameContext(
  state: InlineBlameState,
  currentAuthorId: string | null,
  displayNames?: ReadonlyMap<string, string> | undefined,
): StructuredDocumentBlameContextValue {
  if (state.status === "off") return INACTIVE_BLAME_CONTEXT;
  const report =
    state.status === "ready" || state.status === "loading"
      ? state.report
      : null;
  if (!report) {
    return { active: true, resolveFieldWriter: () => null };
  }
  const byExactKey = new Map<string, ResolvedFieldBlameBadge>();
  for (const entry of report.fieldBlame) {
    byExactKey.set(
      entry.fieldKey,
      formatFieldBadge(entry, currentAuthorId, displayNames),
    );
  }
  return {
    active: true,
    resolveFieldWriter: (fieldKey) =>
      fieldKey !== undefined ? (byExactKey.get(fieldKey) ?? null) : null,
  };
}

export function StructuredDocumentBlameBanner(params: {
  readonly currentAuthorId: string | null;
  readonly displayNames?: ReadonlyMap<string, string> | undefined;
  readonly onClose: () => void;
  readonly state: InlineBlameState;
}) {
  const { currentAuthorId, displayNames, onClose, state } = params;
  if (state.status === "off") return null;
  const report =
    state.status === "ready" || state.status === "loading"
      ? state.report
      : null;
  const fields = report?.fieldBlame ?? [];

  return (
    <section aria-label="Field blame" className="structured-document-blame">
      <div className="structured-document-blame-header">
        <strong className="structured-document-blame-title">Field Blame</strong>
        <MiniAppButton onClick={onClose} type="button" variant="ghost">
          Close Blame
        </MiniAppButton>
      </div>
      {state.status === "error" ? (
        <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
      ) : state.status === "loading" && !report ? (
        <MiniAppStatus>Loading blame...</MiniAppStatus>
      ) : fields.length > 0 ? (
        <MiniAppKeyValueList>
          {fields.map((entry) => {
            const badge = formatFieldBadge(
              entry,
              currentAuthorId,
              displayNames,
            );
            return (
              <MiniAppKeyValueRow
                key={entry.fieldKey}
                label={humanizeBlameFieldKey(entry.fieldKey)}
                title={badge.title}
              >
                {badge.label}
              </MiniAppKeyValueRow>
            );
          })}
        </MiniAppKeyValueList>
      ) : (
        <MiniAppStatus>
          No field blame available for this document.
        </MiniAppStatus>
      )}
    </section>
  );
}
