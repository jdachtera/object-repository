# Sync deployment — client & server

Offline-first sync is a `SyncBackend` on the client reconciling with a `SyncTarget` on the server. This
page wires a server whose changelog lives in a real store, reached over a transport. For live queries
and optimistic writes on top, see [reactive.md](./reactive.md).

```
client:  SyncBackend({ local: IndexedDBBackend, remote: RemoteSyncTarget(transport) })
                                                          │  pull / push  (HTTP or WS)
server:  createRequestListener( SyncTargetAdapter( BackendSyncTarget(realStore) ) )
                                                    └── durable changelog in Postgres / SQLite / Mongo
```

| Piece | Side | What it is |
| ----- | ---- | ---------- |
| `BackendSyncTarget` | server | a durable `SyncTarget`: the append-only changelog and last-write-wins protocol, persisted in an injected `Backend` |
| `SyncTargetAdapter` | server | exposes a `SyncTarget`'s `pull`/`push` over a transport (the sync analogue of `BackendAdapter`) |
| `RemoteSyncTarget` | client | a `SyncTarget` that proxies `pull`/`push` to the server over a `Transport` |
| `SyncBackend` | client | the offline-first local store + reconcile loop |

## Server

```ts
import { RepositoryManager, text, eq } from "object-repository";
import { SQLiteBackend } from "object-repository/sqlite";               // or object-repository/postgres, object-repository/mongo …
import { BackendSyncTarget } from "object-repository/sync";
import { SyncTargetAdapter, createRequestListener } from "object-repository/transport/server";
import { createServer } from "node:http";

// The changelog is persisted in whatever backend you inject — here a SQLite file.
const store = new SQLiteBackend(db);
const target = new BackendSyncTarget(store);            // durable hub

// The same model definitions the clients use: pushed records are validated against them.
const models = new RepositoryManager();
models.define({ name: "Note", properties: { owner: text({ required: true }), text: text() } });

const adapter = new SyncTargetAdapter({
  target,
  models,
  policy: {                                             // the same rules as PolicyBackend's
    read: (model, ctx) => eq("owner", ctx.identity!.id),               // pull only your own records
    // checked on what's replaced, too; and `undefined === undefined` must not let in a caller without an identity
    write: (model, record, ctx) => ctx.identity !== null && record.owner === ctx.identity.id,
    hide: (model, ctx) => (isAdmin(ctx) ? null : ["internalNotes"])
  },
  maxChanges: 1_000                                     // per pull; the client pulls again for the rest
});
const listener = createRequestListener(adapter, {
  context: (req) => authenticate(req),                  // → the Context every pull/push runs under
});
createServer(listener).listen(8080);
```

The changelog lives in its own model (`__sync_changes__` by default; override with
`new BackendSyncTarget(store, { changelogModel })`), so it can share a database with other data. The
pull cursor is a server-assigned append sequence, so a change from a device with a lagging clock still
reaches every client; the HLC `version` only arbitrates last-write-wins.

## Client

```ts
import { RepositoryManager } from "object-repository";
import { IndexedDBBackend } from "object-repository/indexeddb";
import { SyncBackend, RemoteSyncTarget } from "object-repository/sync";
import { HttpTransport } from "object-repository/transport";

const remote = new RemoteSyncTarget(new HttpTransport("https://api.example.com", { timeoutMs: 60_000 }));
const backend = new SyncBackend({ local: new IndexedDBBackend(), remote, nodeId: deviceId, fieldLevel: true });
const orm = new RepositoryManager({ backend });

// Reads/writes are instant + local; reconcile() pushes the outbox and pulls remote changes.
await backend.reconcile(ctx);
```

`local` can be any backend: usually `IndexedDBBackend` or `SQLiteBackend` (persists across reloads), or
`InMemoryBackend` (ephemeral). `fieldLevel: true` gives per-field last-write-wins, so concurrent edits to
different fields of one record both survive. **Set it the same on every client.**

**A local store belongs to one account.** It holds what the server let that user read and the edits still to be
pushed, which go out as whoever reconciles next. Emptying it for the next user isn't enough: a reconcile under way
when they signed out goes on, storing its answer and pushing, also after the function `watch()` returned was called.
Open a database for each account, `new IndexedDBBackend({ name: "app-" + userId })`, with a `SyncBackend` and a
transport of its own, one that keeps sending that account's token.

**And it is the server's to write to.** A replica stores whatever models the server sends, so that a later build finds
the records of one this build doesn't declare. Only the library's own bookkeeping is out of its reach. What an
application keeps on the device without syncing it goes into another database.

Reads are the local store's: filters, sorting, paging and counting run in it, and so do `search(…, { index })`
and `nearest(…)` where it has a text or vector search of its own. A portable index's word lists and compact
vectors are kept by each replica for itself and never sent.

`save()` and `remove()` are held until `persist()`, which stamps each write past the version the store holds of
its record and stores it with its outbox entry in one flush. So an edit always beats the version it was made
from, whatever another device's clock wrote there, and what isn't persisted neither lands nor replicates. A
`reconcile()` first persists what was saved before it was called.

`patch()` and `patchWhere()` read the record, compute it and save it, one patch after the other, and only while the record is
as it was read. So of many `inc()` at once all count on the device, a guard (`{ where }`) is held to the record as it is by then,
and where a pull has brought another version meanwhile they go by that one. Through hooks and an access policy over the
`SyncBackend` too. A patch that changes nothing isn't pushed. What another device has counted meanwhile is another matter: each
pushes the number it has come to, and the later one stands. In based mode the server's `merge` settles that, or `onConflict` hears of it.

**`create()`** never overwrites, here as on any store: a uuid that is taken is refused, or left alone with
`onConflict: "ignore"`, and a removed record's uuid is free. A device can't know of a record it hasn't pulled,
though. When two devices create one uuid (the settings an application seeds on every device), the first of the
two creates stands and any edit of the record beats both, in whichever order they are pushed. In based mode the
second device hears of it through `onConflict`, except for an `onConflict: "ignore"` create nobody edited since,
which gives way.

**A removal and an edit made at the same time**: the later one counts. An edit that is later than a removal it
didn't know of brings the record back, on every device, with all the fields it had. A record created on a device
that no push has carried to the server yet isn't what another device removed: that was an earlier record of the
same uuid, and the new one stays, without anything the other held (field by field too, whichever of the two is
later, and also where the removal reaches the server just before the new record does). A field both were made with shows
the value of the first of the two until then, and the new one's own from there on. Without `fieldLevel` nothing
tells what of a record is whose: one edited here after the other was pulled stays as it is here. Once a push has
carried it there, or may have (its answer was lost), a later removal counts. Two devices' records of one uuid that the
server has both had are one record: with `fieldLevel`, an edit of either that is later than a removal brings back what
both held.

## No overwritten edits (based mode)

Last-write-wins keeps the later edit of a record and drops the other. Where an edit must never be lost
(a document, a file), run the clients in based mode and the server with compare and set:

```ts
const target = new BackendSyncTarget(store, {
  compareAndSet: true,
  // Optional: merge an edit with the one it missed. `null` refuses the push (STALE_BASE). Where the record was removed
  // and made anew in between, `removed` has that removal: the two are then edits of different records.
  merge: ({ base, ours, theirs }) => mergeThreeWay(base, ours.record, theirs.record),
});

const backend = new SyncBackend({
  local, remote, nodeId: deviceId, based: true,
  onConflict: ({ model, uuid, local, theirs }) => keepTheirsAside(model, uuid, theirs),
});
```

Each pushed change names its base, the server version its client last had. The server takes it while
the record still stands there, merges it with what it missed (the merged record comes back in the push
result and every client pulls it), or refuses it (also where one push has it merge a large record again and again: each merge is
stored as the whole record). A refused edit is not dropped: it stays on its client,
held, and pulls leave it alone; `onConflict` hears what the server has instead. The client's next save of
the record, changed or as it is, pushes from that version and settles it. A pull never replaces a record with local changes
still to push. Queued changes of one record are pushed as one, the latest. Merging reads the base from
the server's log, so don't `compact()` such a store. Clients without `based` stay last-write-wins on the
same server. Based mode and `fieldLevel` don't combine.

People keep editing while a sync runs:

- An edit made while a push is under way is pushed next, from the change that push carried. Where the
  server merged that one with another edit, the two are merged from it (`SyncChange.baseRecord`).
- An edit made before `onConflict` was called belongs to that conflict: `local` has it, and it settles
  nothing. A save in the hook, or after it was called, does.
- An edit made while a pull is stored keeps the version it was made from.
- A push whose answer got lost is recognized in the log when it is pushed again, or pulled, so a client
  never gets a conflict with its own edit for that, also where the server stored it merged with another or under a
  stamp of its own. An edit made since goes after it, from that change. One case is left: where the server merged it, and
  the app was restarted and the record edited again before the next sync, that edit is merged from the version before
  both, or asked about.
- `onConflict` may call `reconcile()`.

A compare-and-set target also offers:

- `stamp({ ours, record, current, ctx })`: the record to store, for what only the server may set (who
  wrote it, when, a revision number). The client gets the stamped record back as `merged`. What a client without `based`
  pushes is stamped as well (also on a target without `compareAndSet`): it is stored under a version just past the pushed
  one and answered in `conflicts`, so the client takes it in place of its own. For a field-level change `record` is what
  the change makes of the stored record, and what the hook changes of that is set.
- `beforeCommit(accepted, ctx)`: writes it queues on the same backend go out in the same commit as the
  log, so a table kept from the log (current records, one row per push) never disagrees with it. If it
  throws, the push is refused and those writes are dropped. A hook that throws after an `await` drops all
  that is queued on that backend object, so give the target one of its own if other code writes through it.
  A record that doesn't fit a unique key of such a table is refused by itself (`UNIQUE_CONSTRAINT`): the hook
  is then called again for parts of the push, and what fits is stored. A push that is `atomic` is refused whole, all of
  its changes with that code, as the store doesn't say which doesn't fit; a server's own `target.push()` rejects then.
- `partition: { of, scope }`: each change's partition is stored with it, and a pull reads only the one
  its context names. `of` is given the change with the record as the server then has it (for a removal, the record
  it removes). A record that moves to another partition stays on the clients of the one it was in. It is no access
  rule; scope the adapter's policy as well. Up to 3.0.0-rc.9 `of` was given only the tombstone of a removal, so those in
  a log from then mostly have no partition. The first start gives each the one its record was last saved in, and a
  client hears of them with its next session. Where `compact()` left nothing but the removal, it stays without one.
  Give a log its `partition` from the start: records it took without one have none, and scoped clients don't get them.
- A first pull (no cursor) gets each record's current change, not its history, in pages as any pull.
- `atomic(ctx)`: pushes it answers `true` for are all or nothing: where one change is refused or beaten, or the
  adapter's policy or model refuses it, none is stored and the others come back `NOT_APPLIED`. It is meant for a
  server's own multi-record writes. A `SyncBackend` under such a context pushes all it has queued at once, and one
  refusal undoes all of it. What is more than the server takes in one push (`maxPush`, `maxBodyBytes`) isn't sent in
  parts: it stays on the device, and `reconcile()` rejects with `PAYLOAD_TOO_LARGE`, so raise those limits.
- `history(model, uuid, { limit, before })`: a record's logged changes, newest first.
- Hubs in several processes over one store: a unique key on (record, replaced version) lets only one of
  two changes from the same version commit; the other push is read again and merged or refused, as often as
  others get there first (for ten seconds at most: it then fails, and the client pushes again). Under a
  `SyncTargetAdapter`'s policy that holds for every push, with or without a base, on any target. A
  changelog written before (3.0.0-rc.8) gets its two new columns and this key when the target is opened.

## Unique indexes on a replica

Two devices, both offline, can give one value of a unique index to different records, and a server that keeps
only the log takes both. The record that then doesn't fit on a replica **waits** there: it isn't in the store, or
is there as it was before, while everything else is pulled and pushed. The application hears of it:

```ts
const backend = new SyncBackend({
  local, remote, nodeId: deviceId,
  onUniqueConflict: async ({ model, uuid, fields, holder, theirs }) => {
    // `holder`, a record here, has the value of `fields` that `theirs` (the change of `uuid`) needs.
    if (holder) await renameOrAsk(model, holder);   // the next reconcile pushes it, and stores `uuid`
  },
});
```

- Each `reconcile()` tries what waits again. It is stored as soon as the holder has another value or is removed, here
  or on another device, or the server has something newer of the record that fits. All replicas then hold the same.
- The hook is called at the end of a `reconcile()`, in every mode, once per record and holder, also across sessions:
  keep what the user has yet to decide. What waits is stored in the replica (`_sync_state`), and later changes of
  the record are taken into it. Edits of the record that are still to be pushed go on their way meanwhile, and count over
  it once it is stored.
- An edit of the old copy meanwhile is synced as any other edit made without knowing of the server's version.
- Values that records hand on to each other are no conflict, whichever order they come in: a swap of two titles, a
  shift of positions. For a swap the records involved give up the value for a moment, in a flush of its own.
- To have a value unique everywhere, enforce it on the server, in a table kept by `beforeCommit`: the second device's
  record is then refused (`onRejected`, `UNIQUE_CONSTRAINT`) and the first one's takes its place.

A record the store can't take at all (one of its values is more than a column holds, or of a kind a store of your own
refuses) waits in the same way, and so do those of a model it has no table for. All else is synced; `reconcile()` then
rejects with `NOT_STORED` and the record's name, once a session. It is tried again when the server has something newer of
it, and with each new session. (A store that is full takes nothing else of that size either: then `reconcile()` rejects
with the store's error, and all of it comes once there is room.)

## Server-pushed sync

`backend.watch(ctx)` reconciles now and again whenever the server says there are changes to pull, so a
replica stays current without polling:

```ts
const remote = new RemoteSyncTarget(new WebSocketTransport("wss://api.example.com/sync"));
const backend = new SyncBackend({ local: new IndexedDBBackend(), remote, nodeId: deviceId });
const stop = backend.watch(ctx, { onError: (error) => report(error) });
// … later
stop();
```

The `SyncTargetAdapter` serves a change feed over every host (`createRequestListener`'s SSE,
`attachWebSocketServer`, `attachStreamServer`, `DurableObjectSocketHost`). It sends each subscriber a
notice with no data in it after every accepted push the subscriber may see (under the `policy`'s
`read`), and one when the subscriber connects, so a client that reconnects catches up on what it
missed. The client then pulls as usual. Notices that arrive while a reconcile runs are folded into one
more run.

A push through this adapter notifies on its own. When the changelog grows elsewhere (another process
or Worker pushed to the same store), tell the adapter: `adapter.notify()`, or `adapter.notify(changes)`
to tell only the subscribers allowed to see one of them. A `BackendSyncTarget` reports pushes made
through the same instance by itself. On Cloudflare, see
[durable-object-host.md](durable-object-host.md#serving-sync). How much one client's connection may take of the
host is bounded as for any adapter ([deployment.md](deployment.md#what-one-connection-may-take)).

## Guarantees & limits

- **Durable, and several processes.** Sequence numbers come from a sequence in the store
  (`orm.sequence`), so processes sharing one store never hand out the same one, and a restart carries
  on. One process can commit a later number before another commits an earlier one: a pull cursor
  remembers the numbers below it it hasn't seen and asks for them again until they turn up, or for
  `gapTimeoutMs` (default 60 s), so no change is skipped. Without a policy, two processes may both accept a push of
  the same record; every client still ends on the higher version.
- **Compaction.** `target.compact()` removes the changes later ones of the same record make obsolete: those
  before a whole-record change or a removal that stands, and a field-level change each field of which later ones
  hold as new or newer. What a record comes to is kept, a removal too. Run it from a scheduled job; pulls and
  pushes can go on meanwhile. A record synced field by field that has more than 200 changes in the log is seen to at its
  next push, where there is a policy or a `stamp` hook: its changes are put together as one, and those before go, also
  from its `history()`. (All of them are read for each push and pull of the record, and whoever may write it could make
  that take any time.)
- **Old removals.** `target.compact({ keepRemovalsMs: 90 * 86_400_000 })` also drops removals older than that.
  A device that was away for longer is told to start over (`SyncPullResult.reset`): it pulls the log from the
  beginning and then drops the records it holds that the server had and no longer has, also of models the app
  hasn't defined yet. Edits it hasn't pushed stay and are pushed; one of a record removed that long ago brings the
  record back, as the device has it. So does one it did push, if the answer was lost and the log has forgotten the
  record since: the device can't tell the two apart. What the server never had stays: records of a model it doesn't
  serve, ones it refused without saying what it has instead, ones from before the store was synced. A record the policy
  has since hidden from the device goes. Clients up to 3.0.0-rc.9 don't know of starting over and keep their copies, so
  set it once those are gone.
  A device that is updated from one of those doesn't know what it was refused then: what it has of a model of which
  the log names no record stays for good, though the server may have served and lost all of it.
- **Several tabs** over one IndexedDB may each have a `SyncBackend`, under one `nodeId` or under their own. A tab finds
  the others' edits in the store, pushes them as its own, and in based mode keeps the version each was made from. Its
  loaded records and live queries hear of what another tab wrote once that has been synced, with its own next
  `reconcile()`: `watch()` in each. `onConflict` is called in each tab whose push is refused. Milliseconds are left in
  which two tabs can miss each other. A tab stores what it has pulled of a record over what another tab writes to that
  very record in the same moment. That edit is pushed all the same, and is back with the next pull. But an `inc()`, or a
  transaction, that comes in between goes by the value from before, and its check doesn't tell. (Beside a patch in
  another tab it is made again, so of increments made in both tabs all count.) In based mode such an edit counts as made
  from the version pulled. Where the other tab was taking back an edit the server refused, the refused value can stay on
  the device until that field is changed again. Without `fieldLevel`, two edits of one record that both tabs store at the
  same moment come to the later one, also where they are of two fields. And under one `nodeId`, two edits of one field (of
  one record, without `fieldLevel`) that both tabs store in the same millisecond can leave the device with the one the
  others don't get. Where that must not be, edit and sync in one tab at a time.
- **Migrations.** Each device migrates its own store, with the edits it hasn't pushed
  ([MIGRATIONS.md](MIGRATIONS.md#decorated-and-synced-stacks)). The server's log keeps every record as it was pushed,
  so a device that starts with an empty store gets those nobody has saved since in the old shape. For a renamed
  field, go on declaring the old name (`text({ deprecatedSince, mirrors })`) on the clients: it is read from there.
- **What is written and pushed.** A save, a patch or a transaction writes the fields it changed into the record as it is on
  the device by then, in every mode: it undoes nothing that a pull, or another part of the application, has changed in other
  fields. What is pushed is one change per record, the latest, however often it was edited offline. Each carries the whole
  record, and without `fieldLevel` counts as that between devices. Where only a title changes often beside a large field (an
  embedding, a document's text), keep the large field in a model of its own.
- **Reconcile is client-driven or notified.** Call `reconcile()` yourself, or `watch()` it on the
  server's notices. A notice carries no data: what it says is only that a pull would return something.
  Calls run one after another, and those made while one waits for its turn come down to that one. The first of a
  session pulls the log from the beginning.
- **A server that doesn't answer.** A connection can die without an error (a network switch, a laptop that slept),
  and the request on it never end. `SyncBackend` gives a request a minute (`requestTimeoutMs`), then `reconcile()`
  rejects with `TIMEOUT` and the next one asks anew. A push has a second more per 8 kB, and after a timeout the next
  request has twice as long and carries less, so a slow connection gets there. An answer that comes later is passed
  over, and a push that did reach the server is recognized. Set the transport's own `timeoutMs` as well: it ends the
  request, of which a browser allows only so many at a time.
- **The handshake** names the optional parts of the protocol each end understands (`features`, now `reset`).
  Names the other end doesn't know are ignored, so either end can be updated first.
- **Auth.** The transport supplies the `Context`; the adapter's `policy` authorizes. A pull leaves out
  changes whose record the caller can't `read` (a removal passes: it reveals only a uuid) and strips
  `hide`'s fields. A push is refused unless every change, and the record it replaces, passes `write`,
  so a client can't take over another's record by pushing under its uuid. Each change is judged by what its record is
  at the moment it is stored, whatever else is pushed at that time, here or by another process, and so is what
  `merge` makes of it (what `stamp` sets on it is the server's own, and isn't). Two things are past that: a target of your
  own that doesn't ask (`SyncTarget.judges`), whose adapter judges the pushes that come through it one after the other, and
  what a server's own code pushes into the target in another process at that very moment: pass
  `target.push(changes, ctx, { judge: (change) => change })` there, which takes everything and is waited for. A
  pushed record without its hidden fields keeps their stored values. One that has them is taken without them, and keeps
  the stored ones too: see [Fields hidden later](#guarantees--limits) below. While a field is
  being renamed, a rule that names the new field goes by the old one, which holds the value until the window closes, and
  hides both. The library's own fields (`__…`) are dropped in both directions. A record that stops matching the read
  filter (its owner changed) stays on the clients that already had it.
- **Fields hidden later.** Every edit carries the whole record, and a device may hold a field from before `hide` named it. The
  edit goes through without that field, which keeps its stored value, and the push's answer names it (`SyncPushResult.ignored`).
  The server can't tell whether the user had changed it, and it doesn't compare it with the stored one: a client could try values
  until one is taken. The device can tell. It drops its copy of the field, and calls `onIgnored` where the user had changed it,
  with the record as it was pushed (`local`):
  `onIgnored: ({ uuid, fields, local }) => tell(uuid, "You can't change " + fields.join(", ") + " any more.")`.
  A new record counts as setting all it has, a `default` of the client's model too, so leave that out for a field its user may not
  see. One whose hidden field the server's model requires is refused, for there is no stored value to keep. The edit counts with its
  time even where nothing of it is left: it can bring back a record removed before it, and without `fieldLevel` its other fields
  stand over an earlier edit the device hadn't pulled, as those of any edit do.
  Where a unique index of the device leaves out the records that have the field, it may have to stay on the device.
  Before a field is shown to a user again who couldn't see it, have their devices pull: without `fieldLevel` a device that lacks the
  field pushes a record without it, which the server then takes for one that has none. `reconcile()` alone brings only records that
  changed since, so touch those on the server.
  A device that never edits the record keeps what it has pulled, until the record changes on the server: hiding a field
  takes nothing back that was sent, so change a value that has to stay secret. Clients up to 3.0.0-rc.13 are answered
  the same, but don't know of it. They keep their copy, and what their user has set the field to. With `fieldLevel` that
  even stands there once the field is shown again, and reaches the server with the next edit.
- **Auth, removed records.** Every client hears of a removal, and so of the uuid. The record stays that of whoever could
  write it: only they can bring it back by a later edit, remove it once more, or add to what comes back. Anybody else's
  field-level edit of it is refused, or comes to nothing where it is older than the removal. The uuid is free, though: who
  may create records can make one anew under it, which has nothing of the one before, nor of what was hidden in it: where a
  hidden field has to outlast its user's changes, don't let them remove the record. Where the log knows no record (a guessed
  uuid, or one removed before it was ever pushed) or `compact()` has left only its removal, there is nothing to judge by. A
  removal is taken then, but counts for the user it is from alone (`ctx.identity.id`): another's record of that uuid, made
  before it, is stored past it.
- **Auth, field by field.** A `fieldLevel` change carries its device's values of the fields it didn't set, so the
  latest change isn't what the record is. The policy judges the record that all the log's changes of it come to:
  a pull answers with that record, once, rather than with its changes; a push must be allowed to write it as it
  stands and as the push leaves it (and pass as it was sent); a notice goes to those who may read it. The server
  reads those changes from its log for each pull and push, so run `compact()` where records are edited often.
- **Limits.** A pull returns at most `maxChanges` (default 1,000) and sets `hasMore`; `SyncBackend`
  keeps pulling until it has everything. A push carries at most `maxPush` (default 1,000) changes, and the HTTP
  servers take at most `maxBodyBytes` (default 1 MiB). Of one record it carries one change; more of them are taken until
  what the server has to store or look at with each (a merge, `stamp`, hidden fields) comes to 16 MiB more than was sent, and
  the rest refused (`TOO_MANY_CHANGES`). `SyncBackend` pushes up to 500 changes or about 512 kB at
  a time, and less once a server answers that it was too much (`TOO_MANY_CHANGES`, `PAYLOAD_TOO_LARGE`, a
  proxy's 413) or connections keep breaking on it. A record too large by itself stays in the outbox while the
  others go; `reconcile()` then rejects with `PAYLOAD_TOO_LARGE` and names it.
- **Refusals are per change.** A change the policy or the model refuses, or that doesn't fit a unique key of a
  table the server keeps in `beforeCommit` (`UNIQUE_CONSTRAINT`), comes back in the push result's
  `rejected` with the server's current version of the record (once for each record); the rest of the push goes
  through. `SyncBackend` drops the refused change from its outbox, takes the server's version (or drops
  its copy if the server has none it may see), and calls `onRejected`, whose `local` is the refused record as the
  user had it: the place to keep it for them. To store it again with what was wrong put right, name all of it in a patch,
  `notes.patch(uuid, { title: local.title, body: corrected })`. While the hook is called, the record's instance still shows
  the refused edit, so a `save()` made at once can't tell what differs from the server's version: without `fieldLevel` it is of
  all the fields in which the refused record does, and with it only of those the hook changes on the instance.
  An edit that waits to be stored meanwhile is laid over the server's version. Earlier
  edits of the record still queued stay on the device and go on their own (not in based mode, which pushes one change per
  record, nor where pushes are `atomic`: the device is then back at what the server has). A change refused only for its stamp
  (`VERSION_AHEAD`) keeps the edit and is pushed again under a new stamp. So are those queued of the record since, and before
  if they are ahead too, each under one of its own: one of them that is then refused for what it says leaves the others. A
  removal of a record that is removed already and isn't the user's to remove comes to nothing, without a word.
- **Versions are bounded.** The server refuses (`VERSION_AHEAD`) a version that isn't a well-formed HLC
  timestamp or is more than `maxClockSkewMs` (default 5 minutes) ahead of its clock, field versions
  included. A counter of more than six digits counts for the time it would carry over to.
  `maxClockSkewMs: null` accepts any version string.
- **Names are bounded.** A log keeps a record's uuid and versions in the keys of its database, and sorts by them. A uuid of
  more than 1,800 bytes is refused (`VALIDATION_FAILED`), and so is a version of more than 512, or one with NUL or a
  character from U+E000 to U+FFFF (full-width letters, for one), which a database stores or sorts otherwise than a client
  (`VERSION_AHEAD`: the edit stays on the device, and goes once that has another `nodeId`). A version ends in the
  device's `nodeId`: keep that short and plain, a uuid say. The versions of single fields may have such characters, since a
  device sends those of other devices along.
- **Errors.** A store or driver error reaches the client as `SYNC_ERROR: An internal error occurred.`
  Validation and policy refusals keep their message (`VALIDATION_FAILED`, `FORBIDDEN`).
