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
registers every document the device holds. It is the one on-demand action that
re-lists the folder tree from no watermark and re-reads every registered
document. Warm catch-up pairs the watermarked root lane with an unwatermarked
`idsOnly: true` root-membership lane inside the same
`POST /containers/parent-lanes/query` request and derives effective access
changes locally across synced descendant containers and linked documents
([policy access propagation](../document-listing-coverage.md#which-lanes-a-catch-up-lists)),
without adding extra HTTP requests on quiet refreshes.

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

The
[refresh probe](../../../packages/performance/explorer-refresh.md)
(`bun run perf:refresh`) runs both actions through the SDK on accounts of 10,
100 and 1,000 notes, ten to a folder, with no socket, so every remote change
arrives as a lost hint would. Medians of two samples, then one sample after a
second client added three notes to a folder the view shows:

| Notes (folders) | Action | State | Requests | Response bytes | Settled | PostgreSQL statements | Client SQLite statements |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 10 (1) | Refresh | quiet | 1 | 1,513 | 104 ms | 17 | 19 |
| 10 (1) | Rebuild | quiet | 10 | 11,850 | 381 ms | 212 | 515 |
| 100 (10) | Refresh | quiet | 1 | 2,338 | 167 ms | 26 | 28 |
| 100 (10) | Rebuild | quiet | 100 | 49,088 | 1.4 s | 2,298 | 2,930 |
| 1,000 (100) | Refresh | quiet | 4 | 10,627 | 417 ms | 125 | 131 |
| 1,000 (100) | Rebuild | quiet | 964 (at most 1,007) | 434,121 | 14.3 s | 22,232 | 26,907 |
| 1,003 (100) | Refresh | three peer notes | 9 | 125,298 | 905 ms | 227 | 565 |
| 1,006 (100) | Rebuild | three peer notes | 1,014 | 511,594 | 14.9 s | 23,385 | 27,678 |

Every sample showed the peer's notes afterwards. A quiet Refresh grows with
folders, not notes: the crawl lists 32 lanes to a request, so 100 folders
take four requests. Three peer notes add one listing, one batched head read
and one sync for each note, at any size. A Rebuild sends one read-only sync
for nearly every document, a few of them batched as pulls, and at 1,000
notes it costs about 240 times the requests and 180 times the PostgreSQL
statements of a Refresh.
