# Explorer refresh and rebuild

Part of the [request budgets](../request-budgets.md), kept apart for that
document's size.

Explorer's Refresh (`catchUpNow`) is how a user recovers a hint that was lost
while the socket stayed connected. It crawls the folder tree once from each
lane's watermark, lists the root lane from none, lists the documents of every
folder the server has from each lane's watermark, and reads each document those
listings [owe](../document-listing-coverage.md#which-lanes-a-catch-up-lists).
Rebuild Sync State, a toolbar action while Explorer's Sync Lanes view is open,
clears saved principal policy and history caches (preserving checkpoints) before
running Refresh, and then asks to sync every document the device lists, which
leaves out organization profiles and the documents that name folders. It is the
one on-demand action that reads a document no listing owes, so it finds an
update that the listings missed. Each read starts after the document's processed
cursor. Documents without queued edits are read together, up to 32 to a request.
Neither action waits for the document reads it asks for. Warm catch-up pairs the
watermarked root lane with an unwatermarked `idsOnly: true` root-membership lane
inside the same `POST /containers/parent-lanes/query` request and derives
effective access changes locally across synced descendant containers and linked
documents ([policy access
propagation](../document-listing-coverage.md#which-lanes-a-catch-up-lists)),
without adding extra HTTP requests on quiet refreshes.

The simulator's
[`app_refresh_tests.rs`](../../../packages/core/crates/tearleads-sim/src/app_refresh_tests.rs)
pins what the engine sends for a Refresh, on an account of one folder with two
notes: settled, pressed again, after an own edit, after a new note or folder,
after an edit whose hint was lost on an open socket, and after a listing that
failed.
[`engineDeviceFirst.sweeps.test.ts`](../../../packages/app/src/stores/device-first/engineDeviceFirst.sweeps.test.ts)
pins what the app asks the engine for.
[`PaneRestartRequestVolume.test.tsx`](../../../packages/app/src/shell/pane/tests/PaneRestartRequestVolume.test.tsx)
runs both together over the real API: it clicks Refresh and then Rebuild in a
restarted pane with two folders of one note each.

| Method and route | Settled refresh | Refresh after a lost peer note | Rebuild, first after a launch |
| --- | ---: | ---: | ---: |
| `POST /containers/parent-lanes/query` | 1 | 1 | 1 |
| `POST /containers/documents/query` | 2 | 2 | 2 |
| `POST /documents/writer-projections/query` | 0 | 1 | 2 |
| `GET /principals/group/:groupId/policy` | 0 | 0 | 1 |
| `POST /documents/:documentId/sync` (read-only) | 0 | 1 | 1 |
| `POST /documents/pulls/query` | 0 | 0 | 1 |
| **Total** | **3** | **5** | **8** |

A quiet Refresh therefore lists document lanes too, each from its watermark.
A Rebuild clears cached write projections and derived principal policy/history
caches (preserving checkpoints) before listing the root lane. On a post-launch
Rebuild of a personal organization, `PaneRestartRequestVolume.test.tsx` pins
this at 8 requests. In a warm session, evicting those caches means Rebuild also
re-reads write projections and group policies rather than reusing the pre-clear
4-request warm-session cache path (not separately pinned in that test).

The retired legacy TypeScript refresh probe ran both actions through the
pre-Rust SDK on accounts of 10, 100 and 1,000 notes, ten to a folder, with no
socket, so every remote change arrived as a lost hint would. Historical medians
of two samples, then one sample after a second client added three notes to a
folder the view shows. They do not describe the Rust engine, which lists
documents on a quiet Refresh and batches a Rebuild's reads:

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

Every sample showed the peer's notes afterwards. A quiet Refresh grew with
folders, not notes: the crawl lists 32 lanes to a request, so 100 folders
took four requests. Three peer notes added one listing, one batched head read
and one sync for each note, at any size. A Rebuild sent one read-only sync
for nearly every document, a few of them batched as pulls, and at 1,000
notes it cost about 240 times the requests and 180 times the PostgreSQL
statements of a Refresh.
