# Document Listing Coverage

How `@tearleads/client-sdk` finds a peer's edit to an ordinary document after
a restart or a reconnect without probing every document it holds. It
complements [client sync ordering](./client-sync-ordering/document-and-blob-phases.md#remote-pull-eligibility),
which lists every signal that makes a document store probe.

Probing every opened document on each restart and reconnect costs one sync,
and often one writer-projection read, for every document the account holds.
The scope opens every discovered document in the background, so that cost
grew with the account. A container lane's listing answers the same question
for all of its documents at once, so a document whose lane is listed is not
probed on its own.

Each document in a lane's listing carries `updateCount`: how many updates the
server holds for it, read with the row. The server keeps the count on the
document row, in the transaction that inserts an update. The row also carries
the document's access head, which a link change or a rotation moves without
adding an update. The mechanism is the one
[container metadata][metadata-debt] uses:

- Owing a read. A listed document whose count the device's
  [processed cursor](./advisory-op-spans.md#the-processed-cursor) does not
  cover owes one read; a count of 0 never does. The cursor counts only while
  the running judge reached it and the record's persisted frontier still
  covers its version, which are the rules for sending it. A create that
  commits its seed saves the cursor for that one update, and so does the
  provisioning that commits an organization's profile documents, so a
  device's own create owes nothing.
- Access head. A listed document also owes a read, at any count, when its
  listed access head is not the one the record's stored key bundle was issued
  under, which is the head the device's next sync would present. An open
  store keeps the access context of the head it last read, so this is what
  refreshes it after a peer's link change or rotation whose hint was lost. A
  record with no key bundle has completed no pull and is not covered.
- Durability. The debt is written to `document_listing_revalidations`, at the
  listed count and the listed head's access epoch, before the listed row is
  applied and before the lane's watermark advances past it. Applying a row
  whose access epoch moved drops the key bundle the record held, which would
  hide that move from a later check. A listing read from a lagging replica
  never lowers a debt. A pause or a newer sweep that skips any of the
  listing's writes stops the listing, even once the pause is lifted: none of
  its later writes apply and its watermark stays.
- One debt per record. After an identity recovery or a relink, two records
  can name one server document, each with its own cursor and key bundle. Each
  record the listing shows behind owes its own read, and a store reads and
  settles only its own record's. A record whose store is displaced and never
  opens keeps its debt, and no other store waits on it: no listing can show
  that record caught up without a read. The listing that writes a debt and
  the catch-up both ask only a loaded store whose own record owes, so the
  debt costs the document's other store nothing. The displaced record's
  store pays the debt when it opens, and the debt is forgotten once the
  record is gone or names another document.
- Who reads. Once the debt is durable and the listing's rows have applied,
  each loaded store whose own record the listing owed is asked to probe. A
  listing superseded before it applied asks nobody: the debt stays, and the
  catch-up that ends the sweep asks every store a debt names. A store that
  opens later reads its document's debt when its record loads, and a store
  that knows of a debt is not covered until it settles.
- Settling. A completed pull settles the debt it saw before its request, and
  only once the cursor that pull saved counts as many updates as the listing
  advertised and the manifest it saved beside the record's key bundle is the
  listed head or a later one. Each head of a document has its own manifest
  epoch, and a head move raises it, so a manifest at the listed epoch or past
  it read that move, and a debt is not owed forever when the head moves
  again. The key bundle itself can name an earlier manifest that the server
  still admits and no read would reissue, so it is not what settles. A replica
  lagging the listing can answer without the edit, or with the head from
  before the move; the store then asks for one more pull two seconds later,
  and the debt otherwise waits for the next pull, reconnect or restart. A
  debt at a count of 0 is owed for the access head alone.
- Coverage. Every write that changes what a pull or an attachment listing
  returns touches the document row, so the row is published past each of its
  lanes' watermarks. The same write republishes each container the document
  is linked into, and that is what tells the catch-up after an acknowledged
  connection [which lanes to list](#which-lanes-a-catch-up-lists). Its
  listings start after the acknowledgement and revalidate nothing else: only
  Rebuild Sync State, or resuming a paused organization (`resumeSync` in
  `organizationMemberships.ts` runs the same full refresh), still forces
  every registered document.
- Each launch. The initial document probe lists every lane from no
  watermark at least once a launch, one request for every 32 lanes. It lists
  a lane again when that listing failed, and every lane once more when the
  reconciler stops and starts again. Its rows owe reads as a watermarked
  listing's do. A watermarked listing is served only
  the rows that moved, so the probe is what notices a record whose cursor or
  head fell behind a row it was served before, such as one a local backup
  restore put back. Its debts are durable before the open store of each owed
  record is asked to pull; it applies no row and moves no watermark, and a
  failure to write them leaves the probe's own work as it was.

  Because it applies no row, the probe asks each lane for heads only
  (`headsOnly: true`): a row is then the document's id, access epoch, access
  head and update count, which is everything a debt is decided from, in place
  of the full summary with its link set, referenced principals, timestamps
  and access level. The lane passes the same readable-container gate and
  serves the same rows, in the same order, under the same cursor and page
  bound; the API reads no link set and resolves no linked container for it. A
  head is about 180 bytes where a summary is about 640, so the one listing
  that grows with every document an account holds grows under a third as
  fast. A heads listing only ever joins another heads listing in flight.

  The API client accepts a response only when every lane's page is in the
  shape that lane asked for. One lane in the wrong shape refuses the whole
  response, so every lane that request carried, up to 32, counts as one that
  could not be listed, like the lanes of a failed listing: the probe retries
  them within its bounded attempts, and nothing is refused or thrown into
  the launch. The SDK's own per-lane check behind the client is a backstop
  for another implementation of the listing port; through the client it is
  not reached. A catch-up or hinted listing applies its rows, so it still
  asks for full summaries.
- Hints. A store reads hints only once its record has loaded and while a view
  hands it runtimes. The scope remembers which documents the hints it saw
  named, and a store whose document was named before its record loaded probes
  once.
- Fallback. A store probes as before when no listing vouches for it: no
  listing authority is installed for its scope, the container that holds its
  document is not one the sweep lists, its record has not completed a pull,
  or its lane's last listing attempt failed, was refused, or was superseded
  before it applied. A lane the sweep cannot list also has every
  registered document probed at once, and keeps a force for its retry. The
  worst case is the earlier cost, never a refusal.
- Roster profiles. Bound roster profiles live in an organization's
  `Roster Profiles` system container, which stays under the organization root
  with no direct grants other than the Admins group at admin (grants on the
  organization root still inherit down the container tree). The server serves
  bound roster profiles only when a caller with container `admin` access lists
  that container itself, and withholds them from `read`/`write` callers and
  from every other container. Client listing coverage and document-lane debt
  match that `effectiveAccessLevel === "admin"` gate: an admin's listing
  vouches for the container's documents like any other reconcilable container,
  while a `read`/`write` caller neither owes a listing nor treats the withheld
  empty listing as coverage.
- Withheld cursors. A listing owes a read only to a row it is served, and a
  row behind its lane's watermark is not served again. A record that holds a
  [processed cursor its next pull withholds](./advisory-op-spans.md#the-processed-cursor)
  (the device now runs another judge, or its content was restored to an
  older version) owes the pull that judges its updates again, so its store
  probes when it loads and after each acknowledged connection until a pull
  leaves a cursor the next one would send. A store reads the cursor again
  each time its record loads, so a store reset and reloaded over a cursor
  another runtime has since made sendable is covered again.
- Attachments. Attachment bytes download after a sync response, so a document
  that names an attachment whose bytes the device does not hold also probes.
- No-brick. The read is this device's own pull, with its stored commit
  position as the floor, and never waits on another device.

## Which lanes a catch-up lists

Listing every known document lane after every acknowledged connection costs
one request for every 32 folders whether or not anything changed. The tree
crawl that the same acknowledgement starts already says which folders moved.

- Publication. Every server write that changes what a container's document
  lane returns also republishes the container's row: a content write, an
  attachment bind or detach, a create, a link, an unlink and a purge each
  touch the containers the document is linked into. The row then sits past
  the watermark of the lane that serves it: its parent's child lane, or the
  root lane for a container granted directly.
- Owing a listing. A tree listing that is served a container's row past its
  watermark owes that container's document lane one listing, in
  `document_lane_revalidations`, before the row is applied and before the
  serving lane's watermark passes it. A rename or a grant republishes the row
  too, so it costs one listing that finds nothing.
- The root lane. It is listed twice in one request: from its watermark, which
  says which root containers moved, and from no watermark, which says which
  containers it holds now. A grant made through a principal policy changes
  that without republishing a row. The second listing owes nothing and saves
  no cursor.
- The catch-up. It waits for the tree crawl the acknowledgement owes, then
  lists the lanes that are [owed](../developer/client-sdk/device-first/architecture.md#owed-document-lanes):
  those with a request, those never settled, and those holding staged
  candidates. A lane the crawl was not served and nothing owes did not move;
  it counts as reconciled for the session without a listing. The known
  containers are read once, before the owed record: a container that becomes
  known while that record is read was not tested, so it is neither listed
  nor counted as reconciled, and the next listing of it finds it owed.
- While it waits. Nothing says yet whether a lane that was known at the
  acknowledgement moved, so unforced work on those lanes is deferred, not sent:
  one queued for an idle listing stays queued for the catch-up's sweep, and a
  root refresh (Explorer opening, a share hint) lists the root lane and leaves
  them to the catch-up. Listed at once all the same: a hint's lane, a folder the
  user opens during the wait, a lane that was already owed a listing when the
  acknowledgement arrived, and a lane found since, which no crawl can vouch for
  (a new device's folders become known while it boots, after its connection was
  acknowledged). The wait takes no turn among the sweeps, so a root or full
  refresh runs beside it and does not end it. The deferral lasts until the
  catch-up's sweep has read its plan and taken the queue entries the plan
  covers, so a root sweep ahead of it in line lists none of its lanes either,
  and the lane lists none the sweep is about to list. A turn that has not come
  15 seconds after the crawl settled (a sweep ahead of it is stuck on its tree
  listing) ends the deferral early; the sweep still runs when its turn comes. A
  turn that has come keeps the deferral while the plan is read, however slow the
  read. An acknowledgement that arrives during the wait shares it, and a listing
  sent before it no longer counts for the fallback below: it may have missed a
  write made while the socket was down. One that arrives after the crawl settled
  supersedes the catch-up and waits on a crawl of its own: the earlier sweep
  then lists nothing, counts nothing as reconciled and wakes no lane, and a lane
  listed at once for it waits for the new crawl.
- Settling. A listing reads its lane's request before it is sent and settles
  only that revision, and only when it applied with no candidate left
  pending. A listing already in flight when the row was served may have been
  answered before the write behind it, so each listing of full rows is a
  request of its own: it carries lane ids no other request has, and the API
  client never answers it from an identical request still in flight. Only
  the probe's listing of heads, which settles nothing, may share one. A
  request whose settling fails stays owed, and the listing still counts as
  applied. A lane's row is written only while its container is stored, so a
  listing in flight across the container's delete settles nothing after the
  cascade cleared the row.
- Fallback. When the crawl did not list every lane it queued, did not settle
  within 15 seconds (it cannot start while the store is not ready or after the
  socket dropped again), the host reports no crawl, or the crawl's outcome or
  the owed record cannot be read, nothing vouches for the lanes it was not
  served, and the catch-up lists every known lane, as it did before lanes were
  owed listings, except one a listing sent after the latest acknowledgement
  already listed with no candidate left pending (a full refresh beside the
  wait, or a hint's lane) and no hint has forced since. A row the client
  refuses each time it is served leaves every reconnect crawl incomplete, so
  while that row stays, every catch-up takes this fallback. When the database
  closes under the wait, the catch-up lists nothing.
- On demand. Explorer's Refresh (`catchUpNow`) runs the unacknowledged
  catch-up below without waiting for a timer: a tree crawl from each lane's
  watermark that lists the root lane from none, then the owed lanes and the
  reads they owe. It waits for no acknowledgement. A crawl that did not
  complete lists every known lane, as the fallback above does, and one whose
  tree listing request failed then rejects, so Explorer reports the failure
  as it did for the full rebuild. In the same state it costs what a
  reconnect costs without its ticket, and it is how a user recovers a hint
  lost on a socket that stayed connected, except one for access a principal
  policy changed (below)
  ([Explorer refresh budgets](./request-budgets/explorer-refresh.md)).
- Outside an acknowledged catch-up. A hint's tree listing, a start's, or a
  retried crawl's owes lanes the same way and lists nothing for them at once.
  The request is durable, so the next acknowledged catch-up lists the lane, as
  does an unacknowledged catch-up (on `owed-discovery` at startup and
  periodically while online without an acknowledged socket, each running its
  own watermarked tree crawl first and falling back to every known lane if
  that crawl did not complete cleanly), and a listing of
  that lane sent for any other reason settles it. A row this device's own write
  republished owes its lane the same way, so that listing is paid at the next
  catch-up, where it finds nothing new. A hint that arrives still forces its
  own lanes.
- Another tab's listings. A catch-up reloads no rows for a lane the crawl
  vouched for, so folder contents another tab sharing the database listed
  and saved reach this tab only when it next lists or reloads that lane.
  Before lanes were owed listings, every catch-up reloaded every lane's rows
  from disk.
- Principal-policy access changes below the root. Access gained or lost
  through a principal policy changes a container's or document's effective
  access level without republishing descendant containers or linked documents.
  Warm catch-up pairs the watermarked `"root"` lane with an unwatermarked
  `idsOnly: true` `"root:membership"` lane in the same
  `POST /containers/parent-lanes/query` batch (falling back to one unwatermarked
  full root listing only when a non-paused root is missing or structurally
  changed). Once the membership sweep drains cleanly, the Rust engine derives
  each non-paused synced container's and linked document's
  `effective_access_level` and `root_lane_member` locally in one SQLite
  savepoint using container access monotonicity
  (`effective(C) = max(directGrant(C), effective(parent))`,
  `effective(D) = max_{C in links(D)} effective(C)`; unobserved containers
  with no held synced parent retain their stored level, and pending local
  `container.move` / `document.placement` intents stay anchored to their
  server-accepted `source_container_id` and `link`/`unlink`/`keep` link
  baselines), evicts cached writer
  projection citations on access changes, and resets an organization's
  `Roster Profiles` document-lane watermark (recording an owed listing) when it
  transitions from non-`admin` to `admin`
  ([`TLP-03-R15`](../protocol-specification/tlp-03-container-access.md#root-membership-access-propagation-and-idsonly-discovery-tlp-03-r15)).
  Rebuild Sync State remains the
  on-demand action that re-lists the full tree from no watermark and re-reads
  every registered document.

[DocumentLanePolling](../../formal/tla/document-sync/DocumentLanePolling.md),
[CatchUpCoordination](../../formal/tla/document-sync/CatchUpCoordination.md),
and
[RootAccessPropagation](../../formal/tla/document-sync/RootAccessPropagation.md)
model this, and `PaneRestartRequestVolume.test.tsx` holds a restart with
nothing changed to no catch-up listing at all.

An SDK that predates the debt advanced lane watermarks without this check, so
a local schema migration forgets every document-lane cursor once. Each lane
then lists from its start, which checks every row. An SDK that predates the
lane requests listed every lane after each connection and recorded nothing for
the lanes a tree listing showed moved, so a second migration marks every
document lane unsettled once: each is listed one more time from its cursor.

Two tabs that share one database share its lane watermarks, its debts and
each saved record, but each keeps its own copy of an open document in memory.
The tab that lists a row records the debt and pulls; the other tab's listing
no longer returns the row. So a catch-up ends with two checks. It reads the
debt table, which finds a debt the first tab has not settled yet. And it
compares each open store's document in memory with the frontier its record
has on disk, which finds a document the first tab has already pulled and
settled: the store is asked for one pull. That pull cites the store's own
version, because the shared cursor was recorded with a version the store does
not cover and is withheld, so the server returns what the copy lacks. With
one tab, a store's document always holds what its record has on disk, and the
comparison asks for nothing. It is not gated on a sign that another tab wrote:
with 10,000 open documents a catch-up's checks took about 30 ms and 15
statements, against SQLite in the same process, nearly all of it comparing
each document in memory with its frontier, and about 4 ms with 1,000. A local
edit another tab has saved and not yet submitted cannot be pulled; it arrives
with the hint for its accepted write.
The catch-up also forgets debts of records the device no longer holds, or that
now name another document, and lane requests of containers it does not store.
[SharedDatabaseListing](../../formal/tla/document-sync/SharedDatabaseListing.md)
models the two tabs.

[metadata-debt]: ./client-sync-ordering/structural-phase.md#container-metadata-under-lost-hints
