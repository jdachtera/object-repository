# Vector search and precomputed search indexes

Design and reference for `vector()`, `nearest()` and `portable` indexes. Text search itself is described
in [QUERY_SURFACE.md](QUERY_SURFACE.md), migrations in [MIGRATIONS.md](MIGRATIONS.md).

## What it is for

Retrieval: find the records whose text or embedding is closest to a question, under the same filters and
read rules as any other query, on whichever engine the application runs on. The library stores vectors
and searches them. It does not split documents, call an embedding model, rerank or prompt: those stay in
the application.

## Principles

1. **The in-memory reference is the spec.** `nearest()` with `exact: true` returns the same records in
   the same order, with the same scores, on every engine. (pgvector picks them in 32-bit arithmetic, so two
   records closer than its rounding can change places at the cut.) Approximation is a choice of speed.
2. **Nothing is computed unless declared.** Without `portable`, a model gains no field, no extra write
   and no storage. An existing `text: true` index means exactly what it did.
3. **Read rules are part of the query.** They are never applied to a finished top 10.
4. **Unfinished work is slower, not wrong.** A record that has no precomputed value yet is still found.
5. **No silent slowness.** A search that would read too many records fails and says what to do.

## API

```ts
const chunks = orm.define({
  name: "chunks",
  properties: {
    content: text(),
    embedding: vector({ dimensions: 1536 })
  },
  indexes: [
    { name: "content_text", fields: ["content"], text: true, portable: true },
    { name: "content_vec", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }
  ]
});

const hits = await chunks.all().filter(eq("product", "x")).nearest("embedding", queryVector, { limit: 10 });
// [{ record, score }, …], best first

await chunks.all().search("refund policy", { fields: ["content"], index: "content_text", limit: 10 });
```

### `vector({ dimensions })`

A `number[]` of exactly `dimensions` finite numbers. Values are kept at 32-bit precision, as every vector
engine keeps them: a value reads back with about seven significant digits.

The number of dimensions belongs to the embedding model, so a new model means a new field: add it, fill it
from a background job, switch the searches, then drop the old one. Changing `dimensions` in place would
leave vectors of the old length behind, which Postgres then refuses to compare or index.

The stored form is the text `[0.1,0.2,…]`, each number the shortest decimal that names its 32-bit value: in
a text column, in filters, in a sync, a patch, a migration and a copy. The cost is size: about 12 to 19 KB
for 1,536 dimensions, where the numbers alone take 6 KB.

**On Postgres with pgvector the column is of type `vector(n)`**, if the extension is there when the column is
added (provisioning tries to create it, in the schema `public` where it may). Postgres then compares the
numbers instead of parsing text. 10,000 rows of 1,536 dimensions, no index: an exact search takes 0.09 s
instead of 2.8 s, writing them 3 s instead of 14 s, and the table 80 MB instead of 120 MB. What the
application, a filter or a migration sees is the same text either way. It means:

- Postgres refuses a vector of another length. A field declared with other `dimensions` than its column has is
  reported to `onProvisionError`.
- The column belongs to the extension: `DROP EXTENSION vector CASCADE` drops it with its values, and a dump
  restores only where pgvector is installed.
- A text column, from a time without the extension, goes on working, each search casting it. To convert it:
  `ALTER TABLE chunks ALTER COLUMN embedding TYPE vector(1536) USING embedding::vector(1536)`, then restart the
  application, which reads the column's type when it provisions the model.

In a migration the field's type is `"vector(1536)"`: `m.addField("chunks", "embedding", "vector(1536)")`.
`copyField` to it converts embeddings kept as `array()` or `json()` so far, and `retypeField` takes it to `"text"`.

### `nearest(field, vector, options)`

| Option | Default | |
| --- | --- | --- |
| `limit` | 10 | how many records to return |
| `metric` | the index's, else `"cosine"` | `"cosine"`, `"dot"` or `"euclidean"` |
| `index` | the field's index for that metric | a declared vector index, by name (`<field>_<metric>_idx` for one declared without) |
| `exact` | `false` | compare every matching vector in full |
| `candidates` | see below | how many records an approximate search weighs: more of them find more of the true nearest, and take longer |
| `maxScan` | 20,000 full, 200,000 compact | how many records the portable paths may read |

What `candidates` is depends on the path. Through compact copies: how many records are read in full and
scored, `max(20 × limit, 200)` by default. Through HNSW on Postgres: `hnsw.ef_search`, how many vectors the index
keeps in view while it searches; the default is `max(4 × limit, 100)`, which is also the least it goes down to,
and pgvector's own most is 1,000. An exact search has no use for it.

A higher score is better for every metric: cosine similarity, dot product, or the negated euclidean
distance. Ties go by uuid. Records without a vector never match, nor does an all-zero vector under
cosine, which has no direction. The collection's own order and page don't apply, and a page is refused.

### Which path runs

1. **The engine's own search**, on Postgres with the pgvector extension. With a declared vector index it
   goes through HNSW, up to a `limit` of 1,000; without one, or with `exact`, Postgres compares every matching
   row itself. An ordinary index over a filtered field can still win over HNSW: Postgres then compares only
   the rows it leads to, all of them.
2. **The compact copy**, for a `portable: "compact"` index.
3. **The plain scan**: matching records' vectors are read in pages and compared here.

Paths 2 and 3 throw `ScanLimitError` (`SCAN_LIMIT`) past `maxScan`.

Over a `RemoteBackend` (after its handshake) the server runs these paths and answers with the hits, under its
own limit (`maxScan` on `BackendAdapter`); a text search it can't run is done by the client through reads. A
`SyncBackend` searches its local store.

A condition the store can't run itself, such as `textSearch(…)` or folded matching, is tested here. Path 1 is
then not available, and paths 2 and 3 read what the other conditions leave: every record once, in pages.

## `portable`: precomputed fields

`portable` makes the repository store one extra field for each field of the index, computed on every write:

| Index | Field | Holds |
| --- | --- | --- |
| `vector: { portable: "compact" }` | `__vec_<field>` | one bit per dimension and three numbers, base64: 268 characters for 1,536 dimensions |
| `text: true, portable: true` | `__words_<field>` | the distinct words of that field, folded (case and accents) |

The field never appears on an instance. Property names starting with `__` are refused. Two indexes over one
field share its copy. A path (`meta.note`) or a long name is folded and gets a hash, so that every engine
takes it as a column: `derivedFieldNames(index)` gives the names.
It is written on every engine, Postgres included: a replica synced to IndexedDB or a Postgres without
pgvector can then use it. Leave `portable` out where only pgvector will ever search.

**Compact vectors.** The copy says for each dimension whether the value is above the vector's own mean, and
holds the mean, the standard deviation and the size of a typical step from the mean. The search reads only
uuids and compact copies, estimates each score from them and the full query vector, then loads the best
`candidates` and scores them on their full vectors. Scores are therefore always exact; only which records
reach the last step is approximate. This saves transfer and parsing, not the pass over the matching
records. IndexedDB reads whole records either way, so there it saves only the parsing.

How much of the true top 10 it finds depends on the data. Measured with 20,000 vectors of 768 dimensions and
the default 200 candidates (cosine / dot / euclidean):

| Vectors | Found |
| --- | --- |
| clustered, as text embeddings are | 0.86 / 0.86 / 0.86 |
| independent random values, unrelated query | 0.77 / 0.78 / 0.91 |
| the same, of very different lengths | 0.80 / 0.94 / 1.00 |
| no negative values, uniform | 0.92 / 1.00 / 0.91 |
| no negative values, half of them 0 | 0.93 / 0.93 / 0.93 |
| word counts, 95% zeros | 0.82 / 0.96 / 0.49 |
| random signed values, 95% zeros | 0.40 / 0.61 / 0.65 |
| no negative values, a few far larger than the rest | 0.32 / 0.32 / 0.32 |

So it suits embeddings. For very sparse data, or where a few dimensions carry most of a vector, raise
`candidates` or search with `exact: true`, and check the result against `exact: true` on your own data either
way. All-zero and constant vectors, as some applications store for a failed embedding, don't take the places
of others.

**Words.** With the engine's own text search unavailable, `search(…, { index })` asks the store for records
holding the words of the query instead of reading all of them. Matching is by whole word, as in an
engine's text index, where the search without `portable` matches parts of words. A query of exclusions
alone (`-draft`) has no word to ask for and reads them all. It helps on MySQL, and
on IndexedDB, where a multi-entry index serves it. Text without spaces between words (Chinese, Japanese,
Thai) is not split, so leave `portable` out there.

Of what the lists leave, the search reads the uuid and the searched fields, a page at a time, scores them here, and
then loads whole records for the hits alone, still under the filter: embeddings stay where they are. (IndexedDB and
the in-memory store read whole records either way.) A query may be of any length: more words than a statement can
bind are looked for in the texts.

While a field is being renamed (its compatibility window is open), an older build writes only the old name.
Neither the engine's index nor a copy of the new one is used then: `search` and `nearest` read the field that
holds the value.

### Writes

Every path that writes a source field writes the copy with it, and only then: `save`, `patch`, `patchWhere`,
`upsert`. A `HooksBackend` computes the copies again after `beforeSave`, and `copyBackend` from what it writes. A
patch that computes the source in the store (`setExpr`), or writes inside it (`"meta.note"` as
part of `meta`), needs the stored value, so it takes the checked read-and-compare path.

A writer that doesn't know the index leaves the copy as it was: an older build during a rolling deploy, a
client without the declaration, raw SQL. A stale compact copy can cost a hit, never give a wrong score. A
stale word list can hide a record from a word just added to it. Hence the second pass below.

## Text and vectors together

Word search finds names, codes and rare terms that an embedding blurs; vector search finds what is said in
other words. Run both for the same question and merge them by rank:

```ts
import { mergeRanked } from "object-repository";

const [byText, byVector] = await Promise.all([
  chunks.all().search(question, { fields: ["content"], index: "content_text", match: "any", limit: 50 }),
  chunks.all().nearest("embedding", questionVector, { limit: 50 })
]);
const best = mergeRanked([byText, byVector], { limit: 10 }); // [{ record, score }, …]
```

`match: "any"` is what a typed question needs: `search` otherwise requires every word, and no text holds all of
"How do I reset my password?". A record holding any word or phrase matches, an excluded one still
excludes, and the best come first. In the portable search that is the text of every record with a "how" or a "my" in
it to read, which `maxScan` doesn't bound: some 5 MB for 6,000 chunks of 800 characters, half a second. Narrow a large
collection by a filter there. In the portable search a word weighs by how rare it is among the matching
records, so "how" and "my" count for little. Postgres, Mongo and SQLite rank with their own score, of which
only SQLite's weighs rarity: declare the index's `language` on the other two, so that stop words are left out
and words are stemmed. On Mongo, a query with a phrase beside other terms runs portably.

`mergeRanked` gives a record `1 / (60 + place)` for each list it is in and sums them (reciprocal rank
fusion). The two scores themselves don't compare, so they are not used. Pass longer lists than you need: a
record that is tenth in both can beat one that is first in one.

## Backfill, as part of a migration

```ts
up(m) {
  m.addIndex("chunks", {
    name: "content_vec",
    fields: ["embedding"],
    vector: { metric: "cosine", dimensions: 1536, portable: "compact" }
  });
}
```

`dimensions` is the number the field's `vector()` has. An index that can't work (no `dimensions`, a field
nobody declares) is refused before anything runs.

`addIndex` with `portable` records three kinds of step: `addField` for each field the index keeps, the index
itself, and `fillIndex`, which computes those fields for the stored records. So it also works where
migrations own the schema (`ensureSchema: false`), and there builds the engine's own search index too.

The fill runs last, when every other step of the run is done, page by page on every engine; an interrupted
one goes on with the next `migrate()`. It writes only the copies that aren't their value's, and each only
while the record still holds the value it was computed from: an edit or a removal by a running application
stands. A page's records are locked while that page is written, no longer. If `migrate()` runs before the
application starts serving, so does the fill. On D1 it takes about two statements a record: a Worker's limit
on queries may stop it, and the next run goes on.

In a migration with a `schemaVersion`, the fill runs in the expand phase and again in the contract phase,
once older builds are gone, to correct what they left stale. Without one there is no second pass: use it
only when no older build is running, or run `fillIndex` again later. Until the first pass has reached a
record, it is compared in full (vectors) or read and checked (text). On IndexedDB each device runs its own
migration.

Later migrations that rewrite an indexed field (`transform`, `copyField`, `addField` with a fill,
`retypeField`, a rename's release) leave its copies right. Where the store runs such a step as one statement,
the copies follow at the end of the run, and until then a search can miss a word the step has just written.
`sql()` can't be followed:

```ts
m.sql(`UPDATE chunks SET content = replace(content, 'Acme', 'Apex')`);
m.fillIndex("chunks", { name: "content_text", fields: ["content"], text: true, portable: true });
```

To remove a portable index: `dropIndex`, then `dropField(model, name)` for each of `derivedFieldNames(index)`
that no other index of the model keeps.

Creating embeddings is not a migration: it calls a paid, rate-limited service. Use a background job:
`chunks.all().filter(isNull("embedding"))`, in batches.

## Read rules

- `PolicyBackend` adds the read filter to a text or vector search before the engine runs it.
- Searching a hidden field, or a text index over one, is refused. The copy of a hidden field is hidden with
  it. A context that can't see the field can't write or patch it, and leaves its copy as it is when it saves
  or patches others.
- A client's own copy is never trusted: `BackendAdapter` computes the precomputed fields from the server's
  model, also for a client that doesn't declare the index. Sync doesn't send them at all; each replica
  computes its own for what it receives.
- HNSW filters after it searches, so a strict filter can leave too few hits. The search widens (iterative
  scan, pgvector 0.8+) and, if it still returns fewer than `limit`, runs again exactly.
- No score, and no hit, tells of a record the caller can't read. But which of the caller's own records an approximate search
  misses, and how long it takes, depends on all the vectors around the query, others' included: many of them there show as a
  near record left out that an `exact` search finds. Where even that may not be known, declare no vector index
  on the model, or keep each tenant's vectors in a table of their own.
- SQLite's `bm25` weighs a word by how rare it is in the whole table, which would let one tenant's scores
  reveal another's words. Under a read filter the portable search runs instead.

## Engines

| Engine | `nearest()` | `search(…, { index })` |
| --- | --- | --- |
| Postgres + pgvector | in the database, HNSW with an index | in the database |
| Postgres without it | portable | in the database |
| SQLite, D1 | portable | FTS5; portable under a read filter |
| MySQL | portable | portable |
| Mongo | portable | `$text`, through the one text index a collection has; portable through any other |
| IndexedDB, in-memory | portable | portable |

On Mongo, each of several words is searched for by itself and what all of them find is kept, so words are
stemmed and stop words left out there as in a query of one word.

Provisioning builds the index while it holds the table against writes, as every index it builds; on a large
table, build it yourself first with `CREATE INDEX CONCURRENTLY` under the same name (`<model>_<index>`).

A vector index on Postgres is HNSW over the vectors, or over them as `halfvec` for 2,001 to 4,000 dimensions
(pgvector 0.7+). Above that, comparison is exact in the database. The
extension may be in any schema the role can use. Provisioning runs `CREATE EXTENSION IF
NOT EXISTS vector`; if the server refuses, the model works without it and, unless the index is
`portable`, a warning goes to `onProvisionError`.

- **`halfvec` holds 16-bit numbers**, up to 65,504. With an index over more than 2,000 dimensions Postgres
  refuses to save a larger value, where every other engine, and Postgres without the index, takes it.
  An index declared over data with such a value (or, in a text column, with vectors of another length) isn't
  built: that is reported, and searches compare every matching record.
- **pgvector computes in 32 bits.** For vectors of a length from 1e-15 to 1e15 that decides nothing but ties. A
  query outside that range is compared here, not in the database, and so are up to 1,000 stored vectors for
  which the database's sums overflow or come to nothing. Embeddings are nowhere near it.
- **A search through HNSW sets three options** (`enable_seqscan`, `hnsw.ef_search`, `hnsw.iterative_scan`) for
  itself alone. With a pool that takes a short transaction. On a single client, or inside `orm.transaction`,
  a transaction that is open stays open and has its own values back afterwards; several searches started at once
  in it run one after the other.

## Build order

1. Text search through `PolicyBackend`.
2. `vector()` and `nearest()` with the plain scan.
3. pgvector.
4. Compact vectors, with the migration backfill.
5. The word list, on the same mechanism.

## Not in this round

- Cluster numbers next to the compact copy, which would let any engine skip most records through an
  ordinary index. This is the step that takes portable search past a few hundred thousand records.
- Native search on Mongo (Vector Search), SQLite (sqlite-vec) and D1 (Vectorize).
