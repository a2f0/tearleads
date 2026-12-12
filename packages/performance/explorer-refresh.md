# Explorer refresh probe

Explorer's Refresh runs the catch-up a reconnect runs (`catchUpNow`), and
Rebuild Sync State runs the full rebuild Refresh used to run (`reconcileNow`).
The [pane canary](../../docs/sync/request-budgets/explorer-refresh.md)
pins both on two notes; this probe measures them at 10, 100 and 1,000.

```sh
createdb tearleads_refresh_probe
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_refresh_probe" \
  bun run perf:refresh
DATABASE_URL="postgres://$USER@localhost:5432/tearleads_refresh_probe" \
  bun run perf:refresh --documents 1000 --modes catch-up --samples 5
```

It uses the [document reload](README.md#document-reload) account: the API in this
process, a new account through the SDK, and for each `--documents` size
(default `10,100,1000`) notes added `--per-folder` (default 10) to a folder.
After growing, it reloads once, so the account is in the state a page load
leaves, and shows the folder another client will write to, as a user looking
at it would. Then, for `--samples` (default 2) rounds, it runs each of
`--modes` (default `catch-up,rebuild`) on the running SDK with nothing
changed (`quiet`). Last, for each mode, a second client adds `--peer-edits`
(default 3) notes to that folder and the mode runs once more
(`peer-edited`). No socket is opened, so every remote change arrives as a
lost hint would.

Each refresh is counted from the call until the SDK is idle and no request
moved for `--quiet-ms` (default 1000). Its fields are the reload probe's
(`requests`, `byRoute`, `http`, `settledMs`, `database`, `localSql`), plus
`visibleBefore` and `visibleAfter`, the notes the view listed in the peer's
folder, and `recovered`, whether it listed afterwards every note it listed
before and each note the peer added. A catch-up whose tree listing fails
rejects, which ends the run: the report keeps the measurements before it and
is saved with status `failed`. Reports are saved as
`.test_files/performance/refresh-<run>.json`.
