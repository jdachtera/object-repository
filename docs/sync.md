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
    write: (model, record, ctx) => record.owner === ctx.identity?.id,  // checked on what's replaced, too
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

const remote = new RemoteSyncTarget(new HttpTransport("https://api.example.com"));
const backend = new SyncBackend({ local: new IndexedDBBackend(), remote, nodeId: deviceId, fieldLevel: true });
const orm = new RepositoryManager({ backend });

// Reads/writes are instant + local; reconcile() pushes the outbox and pulls remote changes.
await backend.reconcile(ctx);
```

`local` can be any backend: usually `IndexedDBBackend` (persists across reloads), or `InMemoryBackend`
(ephemeral; re-downloads the log each session). `fieldLevel: true` gives per-field last-write-wins, so
concurrent edits to different fields of one record both survive. **Set it the same on every client.**

## No overwritten edits (based mode)

Last-write-wins keeps the later edit of a record and drops the other. Where an edit must never be lost
(a document, a file), run the clients in based mode and the server with compare and set:

```ts
const target = new BackendSyncTarget(store, {
  compareAndSet: true,
  // Optional: merge an edit with the one it missed. `null` refuses the push (STALE_BASE).
  merge: ({ base, ours, theirs }) => mergeThreeWay(base, ours.record, theirs.record),
});

const backend = new SyncBackend({
  local, remote, nodeId: deviceId, based: true,
  onConflict: ({ model, uuid, local, theirs }) => keepTheirsAside(model, uuid, theirs),
});
```

Each pushed change names its base, the server version its client last had. The server takes it while
the record still stands there, merges it with what it missed (the merged record comes back in the push
result and every client pulls it), or refuses it. A refused edit is not dropped: it stays on its client,
held, and pulls leave it alone; `onConflict` hears what the server has instead. The client's next save of
the record pushes from that version and settles it. A pull never replaces a record with local changes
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
  never gets a conflict with its own edit for that.
- `reconcile()` calls run one after another. `onConflict` may call it.

A compare-and-set target also offers:

- `stamp({ ours, record, current, ctx })`: the record to store, for what only the server may set (who
  wrote it, when, a revision number). The client gets the stamped record back as `merged`.
- `beforeCommit(accepted, ctx)`: writes it queues on the same backend go out in the same commit as the
  log, so a table kept from the log (current records, one row per push) never disagrees with it. If it
  throws, the push is refused and those writes are dropped. A hook that throws after an `await` drops all
  that is queued on that backend object, so give the target one of its own if other code writes through it.
- `partition: { of, scope }`: each change's partition is stored with it, and a pull reads only the one
  its context names. It is no access rule; scope the adapter's policy as well.
- A first pull (no cursor) gets each record's current change, not its history, in pages as any pull.
- `atomic(ctx)`: pushes it answers `true` for are all or nothing (refused others come back `NOT_APPLIED`).
- `history(model, uuid, { limit, before })`: a record's logged changes, newest first.
- Hubs in several processes over one store: a unique key on (record, replaced version) lets only one of
  two changes from the same version commit; the other push is read again and merged or refused. A
  changelog written before (3.0.0-rc.8) gets its two new columns and this key when the target is opened.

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
[durable-object-host.md](durable-object-host.md#serving-sync).

## Guarantees & limits

- **Durable, and several processes.** Sequence numbers come from a sequence in the store
  (`orm.sequence`), so processes sharing one store never hand out the same one, and a restart carries
  on. One process can commit a later number before another commits an earlier one: a pull cursor
  remembers the numbers below it it hasn't seen and asks for them again until they turn up, or for
  `gapTimeoutMs` (default 60 s), so no change is skipped. Two processes may both accept a push of the
  same record; every client still ends on the higher version.
- **Compaction.** `target.compact()` removes the changes a later whole-record change of the same record
  makes obsolete, and keeps each record's latest change (a removal's tombstone too) and field-level
  changes. Run it from a scheduled job; pulls and pushes can go on meanwhile.
- **Reconcile is client-driven or notified.** Call `reconcile()` yourself, or `watch()` it on the
  server's notices. A notice carries no data: what it says is only that a pull would return something.
- **Auth.** The transport supplies the `Context`; the adapter's `policy` authorizes. A pull leaves out
  changes whose record the caller can't `read` (a removal passes: it reveals only a uuid) and strips
  `hide`'s fields. A push is refused unless every change, and the record it replaces, passes `write`,
  so a client can't take over another's record by pushing under its uuid. A pushed record without its
  hidden fields keeps their stored values; one that sets them is refused. A record that stops matching
  the read filter (its owner changed) stays on the clients that already had it.
- **Limits.** A pull returns at most `maxChanges` (default 1,000) and sets `hasMore`; `SyncBackend`
  keeps pulling until it has everything. A push carries at most `maxPush` (default 1,000) changes;
  `SyncBackend` pushes its outbox 500 at a time.
- **Refusals are per change.** A change the policy or the model refuses comes back in the push
  result's `rejected` with the server's current version of the record; the rest of the push goes
  through. `SyncBackend` drops the refused change from its outbox, takes the server's version (or drops
  its copy if the server has none it may see), and calls `onRejected`. A change refused only for its
  stamp (`VERSION_AHEAD`) keeps the edit and is pushed again under a new stamp.
- **Versions are bounded.** The server refuses (`VERSION_AHEAD`) a version that isn't a well-formed HLC
  timestamp or is more than `maxClockSkewMs` (default 5 minutes) ahead of its clock, field versions
  included. `maxClockSkewMs: null` accepts any version string.
- **Errors.** A store or driver error reaches the client as `SYNC_ERROR: An internal error occurred.`
  Validation and policy refusals keep their message (`VALIDATION_FAILED`, `FORBIDDEN`).
