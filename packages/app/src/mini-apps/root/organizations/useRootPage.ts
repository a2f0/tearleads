import type { RootRequestOutcome } from "@tearleads/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { describeRootFailure, describeThrown } from "../identities/rootDisplay";

interface Page<Item, Context> {
  readonly items: ReadonlyArray<Item>;
  readonly nextCursor: string | null;
  /**
   * Data about the whole listing that a page reports, such as the audit
   * trail's operator organization. It lands only with the latest request's
   * page, and a refresh, which clears the rows, keeps it until the next page.
   */
  readonly context?: Context;
}

/** What a request adds to ask for a page: nothing, for the first. */
export interface RootPageQuery {
  readonly cursor?: string;
}

/** A listing's answer as a page; `read` says which part of it is the rows. */
export function toRootPage<
  Data extends { readonly nextCursor: string | null },
  Item,
  Context = never,
>(
  outcome: RootRequestOutcome<Data>,
  read: (data: Data) => Omit<Page<Item, Context>, "nextCursor">,
): RootRequestOutcome<Page<Item, Context>> {
  if (!outcome.ok) return outcome;
  const { data } = outcome;
  return { data: { ...read(data), nextCursor: data.nextCursor }, ok: true };
}

/**
 * Pages through a listing. Another `request` starts again from its first page,
 * and an answer that lands after a newer request started is dropped.
 */
export function useRootPage<Item, Context = never>(
  request: (
    query: RootPageQuery,
  ) => Promise<RootRequestOutcome<Page<Item, Context>>>,
) {
  const [state, setState] = useState<{
    items: ReadonlyArray<Item>;
    nextCursor: string | null;
    loading: boolean;
    error: string | null;
    context: Context | undefined;
  }>({
    items: [],
    nextCursor: null,
    loading: true,
    error: null,
    context: undefined,
  });
  const sequence = useRef(0);
  const load = useCallback(
    async (cursor: string | null) => {
      const started = ++sequence.current;
      setState((current) => ({
        ...current,
        ...(cursor === null ? { items: [], nextCursor: null } : {}),
        loading: true,
        error: null,
      }));
      let result: RootRequestOutcome<Page<Item, Context>>;
      try {
        result = await request(cursor === null ? {} : { cursor });
      } catch (error) {
        result = { ok: false, message: describeThrown(error), status: null };
      }
      if (started !== sequence.current) return;
      if (!result.ok) {
        setState((current) => ({
          ...current,
          loading: false,
          error: describeRootFailure(result),
        }));
        return;
      }
      const page = result.data;
      setState((current) => ({
        items: cursor === null ? page.items : [...current.items, ...page.items],
        nextCursor: page.nextCursor,
        loading: false,
        error: null,
        context: page.context === undefined ? current.context : page.context,
      }));
    },
    [request],
  );
  useEffect(() => {
    void load(null);
    return () => {
      sequence.current += 1;
    };
  }, [load]);
  const refresh = useCallback(() => void load(null), [load]);
  const loadMore = () => {
    if (!state.loading && state.nextCursor !== null)
      void load(state.nextCursor);
  };
  return { ...state, refresh, loadMore };
}
