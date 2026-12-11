# Explorer refresh and rebuild

Part of the [request budgets](../request-budgets.md), kept apart for that
document's size.

Explorer's Refresh runs the catch-up a reconnect runs, on demand
(`catchUpNow`): one tree crawl from each lane's watermark that lists the root
lane from none, a listing of each document lane the crawl was served or that
is [owed a listing](../document-listing-coverage.md#which-lanes-a-catch-up-lists),
and a read of each document those listings owe. It is how a user recovers a
hint that was lost while the socket stayed connected. Rebuild Sync State, a
toolbar action while Explorer's Sync Lanes view is open, keeps what Refresh did
before: it re-lists the folder tree from no watermark, lists every known lane
and revalidates every registered document, and the discovered-document primer
registers every document the device holds. It is the one on-demand action
that re-lists the folder tree from no watermark and re-reads every registered
document. A catch-up lists from watermarks, so it does not see access a
principal policy changed on a row the device already holds, which
republishes nothing
([not covered](../document-listing-coverage.md#which-lanes-a-catch-up-lists)):
when that change's hint is lost, only Rebuild looks at those rows again.

[`PaneRefreshRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneRefreshRequestVolume.test.tsx)
uses the
[restart and reconnect](../request-budgets.md#restart-and-reconnect)
fixture of two folders with one note each and keeps Explorer mounted. Each
measurement starts at the click and ends after the sweep the click started
settles. The lost-hint case adds a second pane, a distinct session of the
same identity restored from the observer's recovery key with a database of
its own, and drops every server event at the MSW broker while that pane
creates a note, with both sockets connected. The observer's folder does not
show the note until the Refresh, and every measured request is the
observer's.

| Method and route | First refresh after local creates | Settled refresh | Refresh after a lost peer note | Rebuild, settled |
| --- | ---: | ---: | ---: | ---: |
| `POST /containers/parent-lanes/query` | 1 | 1 | 1 | 1 |
| `POST /containers/documents/query` | 1 | 0 | 1 | 1 |
| `POST /documents/writer-projections/query` | 0 | 0 | 1 | 0 |
| `POST /documents/:documentId/sync` (all read-only) | 0 | 0 | 1 | 7 |
| **Total** | **2** | **1** | **4** | **9** |

The first Refresh after the device's own creates pays the listing those
creates owed their lanes, which finds nothing new. After that a Refresh is
served no folder's row and lists no document lane. A reconnect in the first
Refresh's state, right after local creates, costs one more request, for its
WebSocket ticket: 3 against 2.
