# Notes that leave a folder

Part of the [request budgets](../request-budgets.md#notes-that-leave-a-folder),
kept apart for that document's size.

A folder's listing is not signed, so a device
[asks for the signed head](../../developer/client-sdk/document-links.md#a-document-that-a-listing-says-is-gone)
of each note that a listing says is gone. Up to 32 notes share one
`POST /documents/writer-projections/query`. The listing itself is the request
that brought the news, and is not counted here.

| When | Head queries |
| --- | --- |
| Somebody takes 1 note out of a folder | 1 |
| Somebody takes 33 notes out of a folder | 2 |
| The same listing comes again, or an older one | None |
| The server refuses the head, or still names the folder | 1 after 15 minutes, then after 30 minutes, 1 hour and so on up to 16 hours, and none after the eighth |
| The user opens a note that such a folder hides, also after the eighth | 1 |
| The user moves a note that such a folder hides | 1 after the server has taken or refused the move, besides what the move itself asks for |
| Somebody moves a note to a folder that this device lists too | 1, or none if the read that the other folder's listing owes comes first |
| A note is removed that this device never read | None, or 1 if its first read was on its way already |
| This device linked or unlinked a note, and lists its folders | None |
| A folder that the device had lost is back, and lists notes that the device still has | 1 request for up to 32 of these notes, once |

The read of a changed note is one head and one pull for that note alone. An
unchanged listing and a listed edit cost what they did before.

[`tests_held_placements.rs`](../../../packages/core/crates/tearleads-runtime/src/sync/tests_held_placements.rs)
pins the rows about 1 and 33 notes, a refused move and the last row on the app's
engine, and
[`step_held_placements_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/placements/step_held_placements_tests.rs)
the waiting times.
[`held_placements_settle_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/placements/held_placements_settle_tests.rs)
pins the row about this device's own link or unlink.
