# Leads for speeding up Bob and Alice scenarios

These notes moved out of the [Bob and Alice coverage map](bob-and-alice-coverage.md).
They come from reading the harness. Except where an item says so, none is
measured, so profile before changing anything. #4060 records that about four
fifths of a scenario is spent outside the engine host.

- **One API per file (done).** Each file used to boot its own server, database,
  and modules. Each of the four workers now keeps one set for all its files; see
  [the measurements](test-optimization.md).
- **Registration.** `Device.register` generates ML-KEM and ML-DSA keys,
  bootstraps, registers, and signs in. Most scenarios do this for two to six
  users, and every new device migrates a new client database.
- **Directory reloads.** `addToOrganization` loads the directory, creates and
  verifies an identity link, commits the group, waits for idle, and loads the
  directory again. Group changes and `revoke` end with the same reload.
- **Serial reads.** `expectAccess` reads on each device of each user in turn. A
  cold read refreshes the tree, waits for idle, and runs discovery.
- **Restarts.** `restart` reopens an encrypted database, which derives its key
  again, and signs in again.
- **Idle polling.** `waitForEngineIdle` needs two quiet polls 25 ms apart, and
  `until` polls every 25 ms.
- **Request history.** `DeviceTransport` parses a copy of every JSON body and
  keeps it.
- **One world per case (left alone).** `createRetryAfterFolderChange` and
  `containerCreateRetryAfterPeerDelete` build ten each,
  `createRetryAfterPeerChange` eight, and `rosterVouchedShare` three. Now that
  files share an API, a world costs little more than its users, each about 0.75
  seconds to register on a busy host. Sharing worlds would save an estimated 30
  seconds of CPU time over both shards, and one failing case could then break
  the cases after it.
- **Waits, which should stay.** `realtimeHints` has four of 150 ms, each before
  a check that no hint arrived. `deviceFirstCatchUp` has eleven quiet windows,
  which end once a device has sent no request for 200 to 400 ms, and its checks
  that nothing was sent rely on them. A shorter wait could miss a late hint or
  request. `createRetryAfterPeerChange` waits 500 ms for a listing to be
  applied, and a listing that is late weakens the test without failing it. All
  of them are small next to the totals.
- **Listing a folder while a request is held (done).** A device's list call ends
  once its sync is quiet, or after 15 seconds. While a scenario holds a request
  back, sync is never quiet, so each folder costs the full 15 seconds. Two cases
  of `createRetryAfterPeerChange` listed two folders that way. They now start
  the calls, wait until the server has answered a listing of each folder, and let
  the held request go. On one machine the file went from 84 to 24 seconds.
