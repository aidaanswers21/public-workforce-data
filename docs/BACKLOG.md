# Backlog

## Production blockers

Findings from the independent architecture review that have not been accepted
by the human owner. A staged implementation may address a finding, but it
remains listed until the owner accepts the evidence. Each one blocks something
specific, and the thing it blocks does not happen until it is resolved. Owner
is the human repository owner in every case: a model may propose and implement,
and only a person may accept.

**No live source may be fetched and no real outreach export may be used until
the applicable blockers below are resolved.**

### C12: production source-policy wiring

- **Risk.** The source-policy gate is enforced in `CrawlEngine`, but nothing
  loads real policy rows into it at run time, and no operator command records a
  review or an approval. A production run today would gate against an empty
  registry, which refuses everything or, if `allowUnreviewedSources` were set,
  permits everything.
- **Required resolution.** Load `source_policies` into the registry at job
  start; add admin commands to record a review and a production approval; fail a
  run whose targets include a domain with no policy row.
- **Required tests.** A run refused for an unreviewed domain; a run permitted
  after an approval is recorded; a prohibited row that no approval can unblock.
- **Status.** Implemented. Approved-batch workers load database policy rows and
  move unreviewed targets to `policy_hold`; the crawler receives the same
  registry. The authenticated operator console records evidence-hashed reviews,
  separate production approvals and audit events, and refuses approval for a
  prohibited source. Independent review and human acceptance remain.

### C13: discovery-worker policy and robots enforcement

- **Risk.** The discovery worker fetches organization sites to find directories.
  It does not go through the source-policy gate, so discovery could reach a
  source the crawler itself would refuse.
- **Required resolution.** Route every discovery fetch through the same gate and
  the same robots provider as the crawl engine.
- **Required tests.** Discovery refuses an unapproved domain; discovery honours
  a robots disallow; a refusal is recorded as `policy_hold` rather than an error.
- **Status.** Implemented with refusal and robots tests. Discovery evaluates
  source policy before robots and robots before its fetch, and records a hold or
  block as a target outcome. Independent review and human acceptance remain.
  **Blocks live crawl until accepted.**

### C14: API authentication and controlled export purposes

- **Risk.** `apps/api` is read-only but unauthenticated, and any caller may name
  any export purpose. Purpose-scoped suppression is only as good as the purpose
  string being trustworthy.
- **Required resolution.** Authenticate the API; hold declared purposes in a
  controlled table with an owner and an approval; reject an unknown purpose.
- **Required tests.** An unauthenticated request is refused; an unregistered
  purpose is refused; a purpose-scoped suppression is honoured for the purpose
  it names and not for others.
- **Status.** Implemented. Every non-health API request goes through an injected
  authenticator, and record reads require an active row in `export_purposes`
  with a named owner, approver and approval time. Tests refuse unauthenticated
  and unregistered-purpose requests; repository tests exercise purpose-scoped
  suppression. Independent review and human acceptance remain.

### C15: geographic suppression inheritance

- **Risk.** `geographic_area` suppression matches the areas listed on a row. It
  does not walk up the area tree, so suppressing a state does not suppress the
  counties inside it, which is what an operator would reasonably expect.
- **Required resolution.** Decide the semantics deliberately, document them, and
  either resolve ancestry for geographic areas as `organization_subtree` does
  for organizations, or rename the scope so it cannot be misread.
- **Required tests.** Suppressing a state withholds a person whose duty location
  is a county inside it, or the documentation says plainly that it does not.
- **Status.** Implemented. Active geographic suppressions are expanded down the
  geographic-area tree once per query, so a state entry withholds county and
  lower-level duty locations. Repository tests exercise the inherited case.
  Independent review and human acceptance remain.

### C16: concurrent audit-chain correctness

- **Risk.** `audit_event_append` reads the last hash and inserts. Two concurrent
  writers can read the same predecessor and produce a forked chain, which
  `verifyAuditChain` would report as tampering.
- **Required resolution.** Serialize appends, with an advisory lock or a
  monotonic sequence the hash covers.
- **Required tests.** Concurrent appends produce a chain that verifies; a
  deliberate tamper still fails verification.
- **Status.** Implemented in migration 0011. The single-connection harness
  covers sequence uniqueness, timestamp ties and tamper detection. On
  2026-09-04, 20 simultaneous appends against the dedicated Supabase project
  produced 20 distinct sequence numbers; every previous-hash link and every
  recomputed hash verified. Independent review and human acceptance remain.

### C17: national-scale ancestry and suppression queries

- **Risk.** `ORG_ANCESTRY_CTE` and the suppression filter are recursive and
  correlated. They are exercised against tens of rows. Nobody has measured them
  against a national organization set.
- **Required resolution.** Load-test both at realistic scale; add the indexes
  the plans want; consider a materialized closure table if the recursive CTE
  does not hold up.
- **Required tests.** A benchmark with a stated row count and a stated budget.
- **Status.** Implemented and measured on the dedicated Supabase project on
  2026-09-04. At 100,000 organizations, 99,999 containment edges and 100,000
  person/assignment/email rows, complete ancestry materialized in 1,831.886 ms
  and the indexed root-subtree suppression scan completed in 670.649 ms, each
  under its 5,000 ms budget. The original query exceeded two minutes; migration
  0015 and a hashed suppressed-subtree plan resolved it. See `BENCHMARKS.md`.
  Independent review and human acceptance remain.

### C18: relationship persistence, cycle prevention and re-observation

- **Risk.** `organization_relationships` refuses a self-reference and nothing
  else. A cycle across three organizations is storable, and the in-memory walk
  is cycle-safe while the recursive CTE relies on the data being acyclic.
  Re-observing a relationship that has ended has no defined semantics.
- **Required resolution.** Reject a cycle on write; define what re-observing an
  ended relationship means and implement it.
- **Required tests.** A three-organization cycle is refused; a relationship that
  ends and is re-observed produces the documented result.
- **Status.** Implemented in migration 0013 and the organization repository.
  Containment writes are serialized, overlapping effective-dated paths are
  cycle-checked in PostgreSQL, and re-observation preserves an ended interval.
  Independent review and human acceptance remain.

### C20: real fetch provenance metadata

- **Risk.** The ingestion pipeline records `httpStatus: 200`, `contentType:
'text/html'` and `robotsAllowed: true` as literals rather than from the
  response. Every stored document version therefore carries three fields that
  look observed and are invented.
- **Required resolution.** Thread the real response metadata from the fetcher
  through the crawl result into the pipeline.
- **Required tests.** A non-200 response stores its real status; a robots
  decision stores what was actually decided.
- **Status.** Implemented. Each harvested record now carries the fetcher's HTTP
  status and content type plus the actual robots decision and note. The
  ingestion pipeline persists those values and uses null when robots was not
  consulted. Tests store a non-200 response without replacing it with 200.
  Independent review and human acceptance remain.

### C21: checkpointing, budgets, concurrency and robots failure behaviour

- **Risk.** Checkpoints are written and never read back on restart; budgets are
  per run rather than across a resumed run; there is no cross-domain scheduler;
  and an unreachable robots.txt is treated as permissive, which is the wrong
  default for a source that may be refusing us.
- **Required resolution.** Resume from a stored checkpoint; carry budgets across
  a resume; schedule across domains; decide and document the robots-unreachable
  policy, defaulting to refusal for a production run.
- **Required tests.** A resumed run does not re-fetch; a resumed run respects the
  original budget; an unreachable robots.txt refuses in production mode.
- **Status.** Implemented. The database now owns finite approved
  batches, expiring job leases, one active job per registrable domain, page and
  error stops, crawl-run retention across a lease expiry, and fail-closed
  production robots behavior. Checkpoints now restore the per-domain page and
  failure counters, no-progress counter, pagination tokens, and pending POST
  request details; a task stopped before a budget check remains first in the
  resume queue. On 2026-09-04, 12 simultaneous workers against the dedicated
  Supabase project claimed 12 distinct jobs on 12 domains, and a thirteenth
  claim returned empty. The plan's 15-session pool limit was also confirmed, so
  the deployed process remains capped at 10. Independent review and human
  acceptance remain.

### RLS-1: Supabase row-level security integration test

- **Risk.** Row level security is enabled and forced on every table, and the
  schema-side half is asserted in `packages/database/src/schema.test.ts`. PGlite
  has no `anon` or `authenticated` role and no PostgREST, so no test in this
  repository proves that an anonymous request with a publishable key is actually
  refused.
- **Required resolution.** An integration test against a real Supabase project
  that issues a PostgREST request with the publishable key and asserts it
  returns nothing.
- **Required tests.** The above, per table group, in CI against a throwaway
  project.
- **Status.** The dedicated Supabase project was exercised through PostgREST
  with its publishable key on 2026-09-04. All 49 public application tables
  refused anonymous reads. `pnpm rls:verify` now checks every application table,
  and a manual plus weekly GitHub Actions workflow runs it against credentials
  held in the `supabase-integration` environment. Configuring those CI secrets,
  recording a passing workflow run, independent review and human acceptance
  remain.

Ordered roughly by what unblocks the most. Implemented status is evidence for
independent review and the human owner; it is not approval.

## Blocking a real run, in any jurisdiction

- **Verify the Texas education official sources.** Open each URL in
  `packages/jurisdiction-config/texas-education/src/index.ts`, confirm it
  resolves and is current, download the file, confirm the column names, set
  `verified: true`. Until this is done the importer refuses to run.
- **Review and approve source policies.** Every domain in scope needs a
  `source_policies` row with a recorded review and production approval. The
  crawler refuses production collection otherwise. See `SOURCE_POLICY_REVIEW.md`.
- **AskTED organization materialization is complete.** Migration 0019 and the
  preserved release were applied to the hosted database. It materialized 1,216
  districts, 9,682 campuses and 8,689 published websites. Of 10,898 education
  organizations, 10,602 carry valid enrollment and 296 source sentinel values
  remain preserved in staging while materializing as null.
- **Raw response archiving is implemented.** Every successful production
  source response is gzip-compressed to private S3-compatible storage before
  parsing, and its storage key and observed response metadata are stored on the
  document version. Deployment still needs a private bucket, least-privilege
  worker credentials and a recovery check before a live batch.

## Sector and jurisdiction coverage

- **A shipped state-government jurisdiction configuration.** The sector pack and
  the extensibility constructions exist; no state agency configuration ships.
- **A shipped county or municipal configuration.** Same position. The first one
  will show whether the local-government vocabulary is adequate.
- **A shipped federal configuration.** The federal pack ships; a real agency
  configuration does not. Prefer a bulk dataset over crawling where terms allow.
- **Grow the composed title table** from `pnpm admin titles` output, per sector.
  Titles outside it become the fallback at low confidence.
- **Watch for cross-pack title shadowing** as packs grow.
  `tests/title-taxonomy.test.ts` is the place to assert each new resolution.

## Data quality

- **Model organizational contacts separately.** A "Front Office" row currently
  becomes a person with a `general_inbox` address. The classification is right,
  the person row is not. Needs an `organization_contacts` table and a branch in
  the pipeline.
- **Organizational unit resolution.** A published department string resolves by
  normalized name only. Sub-units, renames and abbreviations are not reconciled.
- **Employment history.** An assignment that disappears from a source is not
  marked inactive; nothing sets `assignment_status = 'inactive'` today.
- **Relationship inference from source files.** Where an import file names a
  parent, the relationship is recorded. Where it does not, nothing infers one,
  and there is no review queue for the gap.
- **Fuzzy organization matching**, behind a review queue. Deliberately absent
  now: silent fuzzy matching is worse than a visible unmatched count.

- **People known only by a worked out name.** A supplied file marks names that
  were derived from an address. Storing one as published would be false, and
  `people.full_name_published` is `NOT NULL`, so these rows are quarantined as
  `name_not_published_and_schema_requires_one`. Resolution: a migration that
  makes the column nullable and adds a place for an unpublished name with how it
  was obtained, plus every reader that assumes a name (`ExportablePersonRow`,
  the people export, search, the published pairs behind pattern learning, and
  candidate generation). Loading the same file again then picks the rows up.
- **People without an address are not joined to the same person with one.** With
  `--include-without-email` a person is identified by organization, name and
  unit. If a later file gives them an address they become a second person.
- **Organizations created from a supplied file need review.** They carry
  `needs_identity_review`, no jurisdiction and no government level, so a
  suppression on a jurisdiction or a level cannot reach them until somebody
  fills those in. Nor can one on a county or any other area below the state: the
  file gives a town name, which does not settle the county, so none is stored.
  Suppression by person, address, domain, organization, state, source, purpose
  and everything does.
- **Answers about employers on a shared mail domain are per file.** The two flags
  cover every match in the file, and an accepted match is asked about again in
  the next one. Recording the other name on the organization would end that.
- **An address that may have passed to somebody new keeps the old name.** The row
  is set aside and the stored person stays exportable until somebody decides.
  Holding the address out of exports would be safer. It needs a hold an operator
  can see and lift, which nothing here offers: a suppression can be added by
  command but not revoked by one, and short forms such as Bob and Robert would be
  held too.
- **An employer that moves to a mail domain another one owns needs its
  `email_domains` edited by hand.** Neither flag settles it and no command does.
- **A repeated or set aside row can still settle which employer is meant.** None
  of these raises a verification result:
  - A row that only repeats an address still creates its employer, because
    `storableRows` in `organizations.ts` counts it. A later file then matches
    that employer by name.
  - A row set aside for another reason, such as a different person's name, still
    counts as the file naming its employer outright.
  - When a file names the stored employer only through a repeated address, the
    other employer's rows are set aside until somebody answers, and the repeated
    person is stored at the stored employer. Answering with
    `--keep-name-matches-apart` on a second load leaves that person there. Giving
    the same answer on the first load puts them at the other employer.
- **A contact row cut by a stray line break is not always told apart from a short
  one.** Two neighbouring rows that are together one row long count as halves.
  The limits, each with what an operator sees:
  - A row cut inside its first cell also sets aside the good row before it. A row
    of 16 values cut just before the page also sets aside the good row after it.
    The sign is a good row listed as `fewer_values_than_columns` beside the
    pieces.
  - **A row of 16 values cut inside the page address is stored with a wrong,
    shortened source page**, and the command exits zero. A reviewer's run saw
    this at 13 of 140 cut positions. The sign is one quarantined row, the
    leftover piece. Before short rows were accepted, such rows were set aside.
  - A row with a worked out name that is broken twice, in the page and just before
    the last value, is stored as if the name were published, and the command exits
    zero. The sign is two quarantined rows.
  - The rule relies on the `email` column being in the second half of the header.
    It is the tenth of 17 today. A layout with `email` early would weaken it, and
    nothing warns about that.
- **Phones on office rows are counted and not stored.**

## Contact store

- **Automatic hand off between systems.** Contact reports arrive as files an
  operator loads, and sendable lists leave as files an operator takes. There is
  deliberately no endpoint, queue or connection to a mail system here. Adding
  one is a separate decision.
- **Source policy for supplied files.** The importer refuses a page whose
  recorded policy is `prohibited` and counts pages with no policy on record. It
  does not require a policy row for the supplier.
- **Files leave the store when they are written.** An opt-out recorded after an
  export's last check is not reflected in that file. `export_addresses` says which files hold
  an address, but nothing recalls them.

## Crawling

- **Browser rendering is implemented as an optional guarded transport.** Chromium
  and its libraries must be installed on the worker. Search-only enumeration and
  platform-specific adapters still need representative source fixtures.
- **Scheduler deployment and soak test.** The durable approved-batch queue,
  cross-worker domain exclusion, expiring leases and checkpoint reload path are
  implemented behind the finite `collection:work` entry point. The Render
  Blueprint defines the private console and worker, and the hosted database
  passed a 12-worker distinct-claim test. The updated worker still needs a
  deployed archive write/recovery check and a small approved live batch.
- **Platform-specific adapters**, once discovery shows which real platforms
  recur. Not before, and only after checking whether the sector vocabulary is
  simply missing the wording.

## Source policy

- **Policy text re-check automation.** Reviews and approvals can be recorded in
  the operator console, but a changed remote policy is not detected
  automatically.

## AI extraction

Unimplemented and gated. If added, it must: require a strict JSON schema; cache
by content hash; store model, prompt version and cost; never invent people,
titles, organizations or emails; route low-confidence output to review; keep the
original source content; record `normalization_method = 'assisted_review'` on
anything it touched; and be a last resort after deterministic HTML and JSON
extraction have both failed.

## Validation

- **A real provider implementation** behind `EmailValidationProvider`. The
  interface, batching and promotion rules are done; no vendor is wired in.
- **Bounce feedback** works from a report file (`pnpm contacts report`). Nothing
  delivers the file automatically.

## Admin

- **Local review foundation is implemented.** The browser surface has a
  workspace-local login, retained fixture data, coverage totals, evidence
  samples, organization counts, recent runs, search, and sign-out. It is not a
  production auth system and does not change C14.
- **Collection projects are implemented locally.** The console can create a
  jurisdiction-and-sector scope, materialize organizations, generate discovery
  targets from published websites, approve finite batches, pause and resume,
  and show target, queue, policy-hold, failure, page and record counts.
- Complete the remaining dashboard described in the brief: progress per level and sector,
  per-organization counts, directories discovered, crawled, published personnel,
  published emails, inferred candidates, validated, suppressed, failed sources,
  unsupported platforms, sources on policy hold, last crawl date, estimated
  cost, policy review workflows, and richer data-quality samples.
- **Governed export download is implemented.** The hosted console can record a
  human-approved purpose and download a collection-project-scoped CSV through
  `ExportRepository`, with the two suppression passes, checksum and audit row.

## Platform

- **Postgres repositories for the remaining tables.** The organization,
  ingestion, crawl, compliance, query and export paths are implemented. Direct
  repositories for `directory_platforms` and `domain_email_patterns` are partly
  inline SQL.
- **n8n webhooks** for job start and completion.
- **CI against a real Postgres service container**, in addition to the
  in-process one.
- **Structured metrics export.** `MetricsCollector` counts in process and is not
  shipped anywhere.
