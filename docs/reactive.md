# Reactive queries & framework binding

Any query can be made live: it re-runs and pushes fresh results after every committed change to its
model, whether a local write or one arriving over the change feed (cascades, remote writes, sync). The
core ships one framework-agnostic primitive; the framework hooks below are a few lines each and live in
your app, not the package.

## The primitive

```ts
import { liveQuery } from "object-repository";

const live = liveQuery(todos.all().filter(eq("done", false)).sort("createdAt"));

const unsubscribe = live.subscribe(() => {
  const { data, error, loading } = live.getSnapshot();
  render(data ?? []);
});
// later: unsubscribe()
```

- **Lazy and ref-counted:** the query runs and the change feed is subscribed on the first `subscribe`;
  both stop on the last unsubscribe.
- **`getSnapshot()`** returns a referentially stable `{ data, error, loading }`, as React's
  `useSyncExternalStore` needs. `data` is `undefined` until the first load; a re-run keeps the prior
  `data` until it resolves.
- **The runner is pluggable:** `liveQuery(coll)` reads `coll.list()`; pass a runner for anything else:
  `liveQuery(coll, c => c.count())`, `liveQuery(coll, c => c.page({ limit: 20 }))`, a `groupBy`, etc.
- **`refetch()`** forces a run now (pull-to-refresh), independent of the feed.

For imperative use, subscribe on the query itself:

```ts
const unsubscribe = todos.all().subscribe(
  (rows) => render(rows),
  (err) => showError(err)
);
```

A live query re-runs only when the changed record matches its filter before or after the write, so a
write to a row outside the filter never wakes it. A filter across relations is followed hop by hop:
`orders` filtered by `customer.address.country` re-runs when an address's `country` moves to or from
the value, and when a customer's `address` changes — not for other customers or addresses, nor for a
customer field the filter doesn't read. Coarser cases:

- An unfiltered query (`all()`) re-runs on every write to its model.
- A query with a relation filter re-runs on every write to its own model.
- A correlated `existsIn` (one using `outer()`) re-runs on every write to the other model.

A live query follows what decides *which* records it returns. To show fields of related records that
can change (`order.customer.name`), make a live query of those too.

## Optimistic writes

There is no separate optimistic-update API: a write is optimistic when it lands in the store the live
query reads from.

**Local-first.** With a local backend, or a `SyncBackend` wrapping one, a write commits locally and
live queries re-run immediately; sync reconciles with the server in the background:

```ts
import { SyncBackend } from "object-repository/sync";
import { IndexedDBBackend } from "object-repository/indexeddb";

const backend = new SyncBackend({ local: new IndexedDBBackend(), remote: syncTarget, nodeId: "device-1" });
const orm = new RepositoryManager({ backend });

todos.save(todos.createInstance({ title: "buy milk", done: false }));
await todos.persist();     // lands locally + wakes live queries NOW; the server sees it later
```

If the server disagrees, reconciliation is last-write-wins (per record, or per field with
`fieldLevel: true`); the converged value arrives as another change event and the query re-renders.

**Remote-only.** A bare `RemoteBackend` has no local store, so the UI updates only after `persist()`
round-trips to the server. For optimism, put a local store in front: `SyncBackend`, or
`multiWriteBackend({ primary: localStore, secondaries: [remote] })`.

**No mutation rebase.** Nothing reverts and replays a write the server rejects. In particular:

- A failed `persist()` (e.g. a unique-constraint error) does not revert the in-memory instance you
  mutated. It does drop the flushed instances from the identity map, so `repo.get(uuid)` reads the
  stored state again (`null` for a record never stored). Re-read to snap back.
- Where a speculative change must be rolled back (inventory, balances), gate the optimistic display
  yourself and wait for the confirmed change event.

## React — `useQuery`

`useSyncExternalStore` binds directly to the primitive (StrictMode- and SSR-safe):

```tsx
import { useMemo, useSyncExternalStore } from "react";
import { liveQuery, type QueryCollection } from "object-repository";

export function useQuery<T>(makeQuery: () => QueryCollection<T>, deps: unknown[] = []) {
  // Rebuild the live query only when deps change; the query builder itself is cheap + immutable.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const live = useMemo(() => liveQuery(makeQuery()), deps);
  return useSyncExternalStore(live.subscribe, live.getSnapshot, live.getSnapshot);
}

// usage
function TodoList() {
  const { data, loading } = useQuery(() => todos.all().where({ done: false }).sort("createdAt"), []);
  if (loading && !data) return <Spinner />;
  return <ul>{data!.map((t) => <li key={t.uuid}>{t.title}</li>)}</ul>;
}
```

On the server `getSnapshot` returns the loading state, so render a skeleton and hydrate on the client.

## Solid — `createQuery`

Solid's `from` adapts the same `subscribe` into a signal:

```tsx
import { from, type Accessor } from "solid-js";
import { liveQuery, type QueryCollection, type LiveState } from "object-repository";

export function createQuery<T>(collection: QueryCollection<T>): Accessor<LiveState<T[]> | undefined> {
  const live = liveQuery(collection);
  return from((set) => {
    set(live.getSnapshot());
    return live.subscribe(() => set(live.getSnapshot()));
  });
}

// usage
function TodoList() {
  const state = createQuery(todos.all().where({ done: false }).sort("createdAt"));
  return (
    <Show when={state()?.data} fallback={<Spinner />}>
      {(rows) => <For each={rows()}>{(t) => <li>{t.title}</li>}</For>}
    </Show>
  );
}
```

For a query whose filter comes from reactive state, rebuild it inside a `createMemo` keyed on that state
(the same shape as React's `deps`), so a new `liveQuery` is created when the inputs change.

## Vue / Svelte

- **Vue:** `shallowRef(live.getSnapshot())` + `onScopeDispose(live.subscribe(() => ref.value = live.getSnapshot()))`.
- **Svelte:** a readable store — `readable(live.getSnapshot(), (set) => live.subscribe(() => set(live.getSnapshot())))`.

In every framework: subscribe on mount, read `getSnapshot()`, unsubscribe on teardown.
