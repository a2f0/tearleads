# Questions before a write

A part of the [request budgets](../request-budgets.md#checks-for-stale-keys) and
of the [device chain reads](./device-chain-reads.md).

A member who removes a device gets a new key, and the removed device keeps the
old one. So before an install writes in a folder, it asks the people whom the
folder names for their devices, and
[gives the folder a new key](../../developer/client-sdk/runtime-behavior.md#shared-organizations)
if one of them has a newer one. It asks only for folders on the path that its
user may give a new key. Its own user's devices are read elsewhere.

| Write | Requests |
| --- | --- |
| In a folder that names nobody else, or that this user may not change | None |
| The first one on a connection | 1 for each other person whom the folder and those above it name, 16 at most |
| Later ones on that connection | None, unless the organization's directory or a realtime `user_key_epoch_changed` hint names a newer key of somebody, or the earlier one asked only some of them |
| In a folder where somebody is known to have a newer key | 1 for each person named there whose devices this install has not read since it started, or 2 if it has never met them; a new document, a move or a new folder reads about 44 at most, and the key waits if that is not enough |
| In a folder of another organization than the one declared on the connection, or without a connection | 1 for each person who was not asked in the last 10 minutes |
| After somebody's devices could not be read, or the server did not know them | 1 for that person after 10 minutes, or on the next connection |
| After what the server said of somebody was refused | 1 for that person on the next connection; without a connection, after 10 minutes |
| After a new document or folder, a move, or a share that failed | The same again: only one that succeeds keeps what was asked, and the incident of somebody who was refused |

A connection counts from the server's `known_organizations_ack` on: from then on
it announces the changes of that one organization. When the connection ends, all
answers do, because a removal could follow that nobody announces. If the server
fails to announce one, it only logs that. An install that stays connected then
goes on with the old key until it connects again, reads the directory for
another reason, or an administrator's install renews the key on
[the daily look](./shared-key-look.md).

One request brings about 0.2 KB if nothing changed. The first for somebody whose
devices this database has not verified brings
[the whole chain](./device-chain-reads.md), and needs a second request. They go
out one after another. One write asks for at most two seconds, counted from its
first question, and with at most 16 requests; somebody whose devices are being
read then is read to the end. Those of whom the directory names a newer key come
first. The next write asks the others. A failed question never stops a write.

The 16 are for one change as a whole, such as a move with its two folders. They
hold only while nobody is known to have a newer key. As soon as somebody is, the
folder is due for a new key, and that comes before the write. Whoever makes it
has to know the devices of everybody in the folder, and reads those whom the
questions left out.

Everything that a change of the page sends has to fit into 64 requests. Of
these, 50 are for new keys, with the questions and the reads for them. A move
needs six of the other 14, and as many again if the server has it start over. A
new key takes 3 requests for its folder and for each one below it on the path,
and 2 if the server wants keys for other folders with it. That leaves 44 to read
people if the folder itself is due, and 3 fewer for each folder between it and
the one that is written in.

If a due key needs more, the write reads as many people as fit and goes out
under the old key. What it has read stays, and the next write reads the others.
So the key waits from 45 people on whose devices were not read since the install
started, or from 23 whom it has never met, and comes with the second write up to
twice as many. An edit and a file are not limited to 64 requests, and read
everybody at once. A share with somebody whose key is outdated reads everybody
too, but it is limited to 64 requests and fails if it needs more. The key of a
folder 15 or more levels above always waits for an edit or a file.

The folder names the people it is shared with by name, and groups. Members of a
group are not asked: a group gets its new key from an administrator's install, on
[the daily look](./shared-key-look.md).
