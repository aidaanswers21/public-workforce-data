# Database benchmarks

## National ancestry and suppression query

Run on 2026-09-04 against the dedicated Supabase project on its smallest
Postgres compute tier. The synthetic dataset contained:

- 100,000 organizations in a balanced four-child hierarchy
- 99,999 active containment relationships
- 100,000 people, assignments and published work-email rows, one per organization
- one active suppression at the root of the organization tree

The acceptance budget was five seconds for the suppression scan and five
seconds for materializing the complete organization ancestry. Both measurements
used PostgreSQL `EXPLAIN ANALYZE`, after `ANALYZE` on the populated tables.

| Measurement                                  | Rows    | Time         | Budget   |
| -------------------------------------------- | ------- | ------------ | -------- |
| Complete ancestry result                     | 883,495 | 1,831.886 ms | 5,000 ms |
| Indexed subtree-suppression scan over people | 100,000 | 670.649 ms   | 5,000 ms |

The first suppression run exceeded the management gateway's roughly two-minute
window. It revealed two independent problems: `email_addresses.person_id` had no
index, and the correlated subtree predicate caused repeated scans of the global
ancestry CTE. Migration 0015 adds the missing index. `QueryRepository` now
walks outward only from active subtree suppressions and uses a hashed membership
subplan, while retaining the in-memory suppression re-check before export.

The synthetic rows were removed after the test and zero benchmark people,
organizations, relationships and source documents remained. The 20 audit-chain
concurrency events described in `BACKLOG.md` are intentionally retained because
audit evidence is append-only.

## Contact store

Run on 2026-12-31 on an Apple M5 Pro with `pnpm contacts:benchmark [rows]`,
against the embedded PostgreSQL 16 (PGlite) in a temporary directory. Every
person is made up. The data has 50,000 organizations already stored in a tree,
250 rows per employer, 11 percent of rows with no address, and two in five mail
domains that refuse checks. The script runs `vacuum analyze` between steps,
which a server does by itself.

| Step                                              | 150,000 rows          | 1,000,000 rows        |
| ------------------------------------------------- | --------------------- | --------------------- |
| Dry run                                           | 5.4 s                 | 37.1 s                |
| First load                                        | 34.4 s, 4,358 rows/s  | 264.2 s, 3,785 rows/s |
| Same file again                                   | 11.8 s, 12,661 rows/s | 84.1 s, 11,893 rows/s |
| Later file changing every title it has            | 39.5 s, 3,802 rows/s  | 342.6 s, 2,919 rows/s |
| Contact report                                    | 47,420 events, 1.2 s  | 314,508 events, 8.5 s |
| Active suppression entries during the exports     | 2,265                 | 15,026                |
| Export of the first 10,000                        | 2.0 s                 | 3.8 s                 |
| Export of everybody sendable in the largest state | 81,678 in 11.9 s      | 543,614 in 107.7 s    |
| Of that, the last check of every address written  | 1.2 s                 | 13.6 s                |
| Export time per page of 5,000 candidates          | 268 ms                | 365 ms                |
| Database size                                     | 832 MB                | 5.2 GB                |

The million row file gave 872,513 people at 5.74 database rows each: one person,
one assignment, 1.02 addresses, 1.02 verification results, 1.33 observations,
0.29 phones and a small share of units and organizations. Load speed barely
changes with size because each batch of 1,000 rows is a fixed number of
statements and finds what it needs by index.

The time for one export page still grows with the store, by about a third between
the two sizes. The message of commit `1643713` says it does not grow and is wrong
on that point.

The last check is one statement over the whole file, and the command line allows
a statement 120 seconds. A list several times larger than these, or a much slower
server, could reach that. The export then fails and leaves no file.

These are not server numbers. An embedded database has no network between the
importer and the data. Against a hosted one, each batch adds roughly fifteen to
twenty round trips, and disk and processor are slower. That has not been
measured.

An earlier form of the export filtered, joined and suppressed in one ordered
query and took 24.6 seconds per page at 150,000 rows. It now picks the next
addresses from an index first. The suppression SQL shared with the people export
was also split into separate lookups with the same meaning, because one `or`
across scopes compared every person with every suppressed address. Later the
entries for one person were taken out of the part that is read once per row, for
the same reason.
