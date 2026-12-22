# Open bugs and gaps

What is known and not fixed, found while the audit of 2026-12-22 was worked off. "Probed" entries were reproduced
on the engines they name; "read" ones follow from the code. Remove an entry with the change that fixes it.

critical: data loss, wrong results without a warning, or a read-rule leak in ordinary use. high: a documented
feature fails in ordinary use. medium: a plausible edge case. low: the rest.

## Low

- `mongo-null-in-array`, probed: on Mongo, `isNull` and `isNotNull` on an undeclared or `embedded()` field take an array holding a null for a null, and on a dotted path these and `exists` look into an array.
- `compact-window-across-processes`, read: if `compact()` runs in another process and an edit revives a removed record within the few milliseconds between its last read and its delete, a field value from before the removal can stay on a device that pulled in that moment. The condition a removal can carry doesn't close it: the deleted rows don't change, a newer one appears beside them. It needs a condition over the log's other rows, or a lock.
- `sync-sends-whole-record`, gap: every pushed edit carries the whole record, its vector included ([PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md)).
- `tiny-vectors-32bit`, estimated: on Postgres, stored vectors of a length around 1e-23 to 1e-20 can rank imprecisely.
