# The daily look at shared organizations

Part of the [request budgets](../request-budgets.md#the-daily-look-at-shared-organizations),
kept apart for that document's size.

The server only
[hints](../organization-read-model-sync.md#newer-member-keys) that a member has
a new key, and it could leave the hint out. So each install of an administrator
reads the keys of the members itself, in every shared organization with other
members, and
[gives new keys](../../developer/client-sdk/runtime-behavior.md#shared-organizations)
to the groups, and then to the folders shared with a member by name, that are
wrapped for an old one.

| When | Requests |
| --- | --- |
| Once in 24 hours, also across restarts, and at the first start after an update | 1 for the user's own device states, 1 for the organization's policy, and 1 for each other member |
| 10 minutes after the organization changed | The same |
| At once when a member's new key is known from another read, or the server's list of members or a realtime `user_key_epoch_changed` hint names one; once as long as it names the same number | The same |
| After a look that left a refused group or folder: 10 minutes later, then after 20, 40 and so on, up to once in 24 hours | The same, and 1 for each attempt to commit the new key |
| After such a look, when the organization changed, a newer key is known, or the user verified the member through a link | The first 2, and 1 for each refused member and each member not read in the last 10 minutes |
| Any other start, and any other user | None |

Every administrator's install that is online looks when a new key is named, so one
removed device costs as many looks as there are such installs. The first to finish
gives the new keys. The others find nothing left to change, or lose the race to
commit and read again.

A run stops after about 24 requests and begins with the first two again, so a
look costs about 6 requests for 5 members, 55 for 50, and 550 for 500. They go
out one after another, never at the same time, because no route answers for
several members. A member whom this install has not verified costs up to four
more if a key is old. The first sync goes first.

Folders cost nothing unless a member has replaced a key since registering. Then
each look sends 1 request for every 32 folders that are shared by name with such
a member, and for each folder that is still wrapped for an old key 1 to change it
and 1 for each reader whose keys were not read yet. A folder that another change
overtook is read once more.

Once the cause of a refusal is gone, the group or folder can keep its old key for
up to a day more if nothing on the device shows that: each retry is a whole look,
so the wait has to grow. It is longer if no administrator's client runs.

A look that fails or is interrupted does not count for the day. It is tried
again after 30 seconds, then after longer pauses of up to 30 minutes.

[`sharedOrgKeyLook.test.ts`](../../../packages/bob-and-alice/src/scenarios/organizations/sharedOrgKeyLook.test.ts)
pins that a second start on the same day reads no member's keys.
