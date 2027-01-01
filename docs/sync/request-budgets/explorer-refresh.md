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
