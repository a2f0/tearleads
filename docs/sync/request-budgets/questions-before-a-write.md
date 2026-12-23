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
| The first one on a connection | 1 for each other person whom the folder and those above it name |
| Later ones on that connection | None, unless the organization's directory names a newer key of somebody |
| In a folder of another organization than the one declared on the connection, or without a connection | 1 for each person who was not asked in the last 10 minutes |
| After somebody's devices could not be read | 1 for that person after 10 minutes, or on the next connection |
| After what the server said of somebody was refused | 1 for that person on the next connection; without a connection, after 10 minutes |

A connection counts from the server's `known_organizations_ack` on: from then on
it announces each change of that one organization. When the connection ends, all
answers do, because a removal could follow that nobody announces.

One request brings about 0.2 KB if nothing changed. The first for somebody whose
devices this database has not verified brings
[the whole chain](./device-chain-reads.md). They go out one after another. One
write asks for at most two seconds, counted from its first question; a question
that is on its way then is waited for. Those of whom the directory names a newer
key come first. The next write asks the others. A failed question never stops a
write.

The folder names the people it is shared with by name, and groups. Members of a
group are not asked: a group gets its new key from an administrator's install, on
[the daily look](./shared-key-look.md).
