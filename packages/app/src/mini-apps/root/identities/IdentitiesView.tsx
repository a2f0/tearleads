import { MIN_ROOT_FINGERPRINT_PREFIX_LENGTH } from "@tearleads/validators/operation";
import { useCallback, useId, useMemo, useState } from "react";
import {
  MiniAppButton,
  MiniAppCheckbox,
  MiniAppInput,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import {
  type RootPageQuery,
  toRootPage,
  useRootPage,
} from "../organizations/useRootPage";
import { RootLoadMore } from "../tables/RootTable";
import { useRootRefresh } from "../tables/useRootRefresh";
import { IdentitiesTable } from "./IdentitiesTable";
import {
  normalizeIdentityFilterDraft,
  parseIdentityFilter,
} from "./rootDisplay";

export function IdentitiesView({
  onSelectIdentity,
}: {
  onSelectIdentity: (userId: string) => void;
}) {
  const rootOnlyId = useId();
  const [draft, setDraft] = useState("");
  // The applied filter only moves on a search with an empty draft, a user ID,
  // or a long enough fingerprint prefix. A rejected search keeps the last
  // applied listing on screen with a hint instead of firing a doomed request.
  const [appliedDraft, setAppliedDraft] = useState("");
  const [draftRejected, setDraftRejected] = useState(false);
  const [rootOnly, setRootOnly] = useState(false);
  const filter = useMemo(
    () => parseIdentityFilter(appliedDraft) ?? null,
    [appliedDraft],
  );
  const root = useRootAdminClient();
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listIdentities({
          ...query,
          ...filter,
          ...(rootOnly ? { rootOnly } : {}),
        }),
        ({ identities }) => ({ items: identities }),
      ),
    [filter, root, rootOnly],
  );
  const page = useRootPage(request);
  const { error, items, loading, refresh } = page;
  useRootRefresh({ loading, refresh });

  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Identities</h2>
      </MiniAppSectionHeading>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (parseIdentityFilter(draft) === undefined) {
            setDraftRejected(true);
            return;
          }
          setDraftRejected(false);
          const normalized = normalizeIdentityFilterDraft(draft);
          if (normalized === appliedDraft) refresh();
          else setAppliedDraft(normalized);
        }}
      >
        <MiniAppToolbar wrap>
          <MiniAppInput
            aria-label="Search identities"
            className="root-console-filter"
            onChange={(event) => {
              setDraft(event.target.value);
              setDraftRejected(false);
            }}
            placeholder="Signing key fingerprint or user ID"
            spellCheck={false}
            value={draft}
          />
          <MiniAppButton type="submit" disabled={loading}>
            Search
          </MiniAppButton>
          <label className="root-console-toggle" htmlFor={rootOnlyId}>
            <MiniAppCheckbox
              checked={rootOnly}
              id={rootOnlyId}
              onChange={(event) => setRootOnly(event.target.checked)}
            />
            Root only
          </label>
        </MiniAppToolbar>
      </form>
      {draftRejected && (
        <MiniAppStatus>
          Enter a full user ID, or at least {MIN_ROOT_FINGERPRINT_PREFIX_LENGTH}{" "}
          hex characters of a signing key fingerprint.
        </MiniAppStatus>
      )}
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      <IdentitiesTable
        identities={items}
        loading={loading}
        onSelect={onSelectIdentity}
      />
      <RootLoadMore page={page} />
    </MiniAppSection>
  );
}
