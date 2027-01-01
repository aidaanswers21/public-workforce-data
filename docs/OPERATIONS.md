# Operations

## Local setup

Requirements: Node 22 and pnpm 10. Docker is optional and needed only for a
separate local Postgres server.

```bash
pnpm install
cp .env.example .env      # fill in DATABASE_URL; leave the rest unset to start
pnpm verify               # format, lint, typecheck, test, build
```

`pnpm verify` needs no database and no network: database tests run against an
in-process PostgreSQL 16, and every crawl test reads saved fixtures. The
typecheck step covers both the packages and the test suite, because the package
builds exclude `*.test.ts`.

### Local operator console

The browser console uses an embedded PostgreSQL database inside this workspace,
so Docker is not required. Its fixture setup never contacts a live source.

```bash
pnpm local:setup  # migrate and seed storage/local-admin-db from saved fixtures
pnpm local:start  # print the private local URL and keep the console running
```

Open the printed URL and use `LOCAL_ADMIN_EMAIL` and `LOCAL_ADMIN_PASSWORD` from
the gitignored `.env.local` file. The server binds to `127.0.0.1`, signs an
HTTP-only same-site session cookie, and displays coverage, evidence samples,
organization counts, and recent fixture runs. Search and sign-out are available
in the browser.

When `.env.local` also contains `DATABASE_URL`, the same private console reads
the managed PostgreSQL database instead of the embedded fixture database. It
does not run the local migration harness against that remote database and still
binds only to `127.0.0.1`, so opening the production database does not publish
the console to the internet.

**Collection projects** lets an operator choose a registered jurisdiction and
sector from dropdowns backed by the controlled taxonomy, choose organization
types with an accessible click-or-drag shelf, materialize organization
membership, generate discovery targets from published website URLs, and release
one finite batch. Exact organization identifiers remain optional advanced text
filters because a national identifier set is not a useful menu. Project creation
and target generation do not access the network. Batch approval records the
signed-in operator, the exact target limit, and a required note. A target is an
organization website, not one person, so a finite batch may produce thousands of
observed public professional records. Approval does not carry to a later batch.
The local console does not start a production worker, and no live batch has run.

Only registered jurisdiction configurations are executable. The menus therefore
grow from the jurisdiction registry and taxonomy instead of presenting an
unbacked national list as ready. Adding the national organization index and each
verified jurisdiction/source configuration will populate the same controls
without adding branches to the console or crawler.

The production entry point refuses to start without one approved batch ID, a
database URL, the crawler identity and private S3-compatible archive
credentials. `STORAGE_ENDPOINT`, `STORAGE_REGION`, `STORAGE_BUCKET`,
`STORAGE_ACCESS_KEY_ID` and `STORAGE_SECRET_ACCESS_KEY` are all required. A
supervised run may use a local job ceiling:

```bash
pnpm collection:work -- --batch-id <approved-batch-uuid> --max-jobs 10
```

To keep working until that one approved batch has no claimable jobs left, use:

```bash
pnpm collection:work -- --batch-id <approved-batch-uuid> --until-batch-complete
```

This is not an unbounded crawl. The batch has a finite, recorded target set and
keeps its page and error circuit breakers, retry limits, per-domain concurrency,
source-policy gate and robots checks. The flag removes only the arbitrary local
worker job count. It cannot continue into a later batch, because approval for
one release is not approval for another.

For a supervised production host, `pnpm collection:daemon` runs the same
approved-job consumer continuously. It sleeps while no eligible job exists and
resumes when an operator approves a finite batch. It may move between approved
batches, but it cannot create or approve a batch and it still evaluates source
policy before claiming each target. `WORKER_POLL_INTERVAL_MS` controls the idle
poll interval from 1 to 60,000 milliseconds.

When a batch encounters an unreviewed domain, the worker makes no request and
moves that job to `policy_hold`. The project page lists each held domain with an
external inspection link and a prefilled policy-review action. After a person
records the decision, the operator must approve a new finite batch. The failed
batch remains immutable audit evidence and never retries itself.

The Render Blueprint runs a private operator web service and one daemon in
Oregon on Starter instances, with automatic deploys disabled. The web service
has a 30-second shutdown window and `/health` returns success only when its
database connection is ready. The worker uses a 300-second graceful shutdown
window. Its build installs the Chromium revision selected by the locked
Playwright dependency. Browser rendering remains off unless
`CRAWLER_RENDER_BROWSER_DOMAINS` contains the approved job's exact hostname; it
does not run Chromium for other jobs. `WORKER_CONCURRENCY=1`
keeps only one browser-backed crawl job active on the Starter worker.
`DATABASE_URL`, admin credentials, `CRAWLER_USER_AGENT`, and
`CRAWLER_CONTACT_URL` remain dashboard-managed
secrets. The worker also requires the five `STORAGE_*` values named above. Both
services use Supabase's published production root certificate from
`config/certificates/supabase-prod-ca-2021.crt` so the session-pool connections
retain full certificate and hostname verification. A worker `SIGINT` or
`SIGTERM` stops new claims; the active job completes and the database pool
closes before the process exits.

The durable claim queue and checkpoints are stored in PostgreSQL, so this
deployment does not require Redis or Render Key Value. Chromium increases build
time and image size even when no rendering domains are configured. It increases
peak worker memory only for the explicitly selected jobs. Concurrency one is the
conservative Starter-plan setting: it reduces throughput, but avoids multiple
browser processes competing for the same memory. Monitor memory and
out-of-memory restarts during the first approved rendered batch; moving to a
larger paid worker plan may be necessary before raising concurrency.

Each rendered page is also bounded to 50 script, stylesheet and API subresource
attempts and a 20-second browser phase. The Blueprint exposes those limits as
`CRAWLER_RENDER_BROWSER_MAX_SUBRESOURCES` and
`CRAWLER_RENDER_BROWSER_DEADLINE_MS`; production validation caps them at 250 and
60,000 milliseconds. Excess or late routes are aborted. If the deadline expires,
the worker uses the already fetched static page instead of waiting indefinitely.

The worker database pool defaults to 10 connections. The dedicated Supabase
project's session pool admitted 12 simultaneous worker connections and refused
an attempted twentieth connection at its 15-session plan ceiling. Keep one
worker at the default pool size so administrative and health connections retain
headroom.

Running that command performs live requests. It therefore requires explicit
human approval for that exact batch every time, in addition to cleared source
policies and all remaining production blockers. Do not use it for local fixture
testing.

### Hosted operator console

The hosted console runs the same neutral project and policy workflows against
managed PostgreSQL. It is a private single-operator application, not the read
API's authentication system. Render terminates HTTPS and the application:

- refuses to start without `DATABASE_URL`, `ADMIN_EMAIL`,
  `ADMIN_PASSWORD_HASH`, `ADMIN_SESSION_SECRET`, and an HTTPS public origin;
- accepts a scrypt password hash, never a plaintext hosted password;
- signs an eight-hour `HttpOnly`, `Secure`, `SameSite=Strict` session cookie;
- validates same-origin request metadata on every state-changing request,
  including a same-host fallback for browsers that omit `Origin`;
- throttles repeated failed logins and sends HSTS and restrictive browser
  security headers; and
- exposes only database readiness at `/health`, with no records or credentials.

`RENDER_EXTERNAL_URL` supplies the expected origin by default.
`ADMIN_PUBLIC_ORIGIN` is only needed for a later custom domain. Use a dedicated
database login for the console and grant only the reads and project/source-policy
writes its repositories require. Do not reuse the worker login: the worker and
console credentials must be independently revocable.

The Starter plan prevents free-tier idle suspension. Render health checks and
process supervision recover a failed process, but they do not repair a bad
release or an unavailable database. Keep deploys manual, verify `/health` after
each release, and use Render's previous deployment rollback if a new release
fails. Rotating a database password requires updating every service that uses
that login before redeploying it.

The **Exports** page creates controlled purposes and downloads a CSV for one
selected collection project. Creating a purpose and producing a file each
require an explicit signed-in confirmation. The repository rejects inactive or
unknown purposes, supports a limited sample or a complete streaming download, applies suppression
in SQL, re-checks it immediately before rendering, and records the export
checksum
and audit event. This repository does not send the file or perform outreach.

The staff-directory CSV is one row per published work email. It includes the
published and parsed name, assignment title and department, organization and
direct parent, organization website, role taxonomy, specialty, duty location,
and email-specific source URL, timestamps, classification, validation and
provenance. It never includes inferred candidates. General office inboxes are
excluded unless the operator explicitly includes them. The compact contacts and
full audit-oriented formats remain available.

For imported accepted-contact artifacts, the displayed source URL comes from
the allowlisted per-record `source_page_url` observation, while the source
document and version columns continue to identify the archived artifact that
provided the evidence. Only allowlisted import metadata is flattened: dataset,
file, line, QA identity method, grade range, organization website, location and
email-source description. Raw source context is never exported. Duplicate rows
are keyed by person, organization and email. If the same organization and email
are attached to different people, both rows remain visible with
`email_identity_conflict=true` for review.

The selected collection project's jurisdiction configuration may name a
role-category flag and its CSV header. The neutral export path applies that
configuration without knowing the vertical. Texas education configures the
staff-directory download as `is_teacher`, derived from the normalized role
category, and imported grade metadata is supplied through the allowlisted
`grade_range_published` observation.

## See it work

```bash
pnpm crawl:fixture
```

Crawls three saved directory pages, ingests them with provenance, crawls them
again to prove the recrawl adds nothing, records an opt-out, and writes
`out/fixture-export.csv` with that person absent. It also demonstrates
organization-subtree suppression: suppressing the parent organization drops the
export to zero rows. No network, no external database, nothing left behind but
the file.

`pnpm local:setup` runs the same scenario with `--persistent`, retaining the
database under the ignored `storage/` directory for the local operator console.
It is separate from the `DATABASE_URL` used by the CLI and migration command.

## Database

```bash
docker compose up -d postgres
pnpm db:migrate                      # apply pending migrations
pnpm db:migrate -- --check           # validate the files, no database needed
pnpm db:migrate -- --rollback 0005   # revert down to and including 0005
```

### One authoritative migration system

**Supabase owns production migration state.** The SQL in `supabase/migrations`
is the source of truth, and Supabase applies it to the production project. The
runner in `packages/database/src/migrations.ts` is a **local development and
test harness** that applies the same SQL to a local or in-process PostgreSQL. It
keeps its own `schema_migrations` bookkeeping for that purpose and must never be
pointed at the production database, because two systems recording what has been
applied is how environments diverge without anyone noticing.

Each migration and its bookkeeping row commit in **one transaction**. PostgreSQL
has transactional DDL, so a migration that fails halfway leaves nothing behind
rather than a partly-changed schema that the next run replays into a second,
unrelated error.

The down scripts in `supabase/migrations/down/` are **test utilities**. They
exist so the migration test can roll the schema down and back up, which is how a
missing drop gets caught. They are not an operational rollback procedure: the
answer to a bad shipped migration is a new migration.

The runner records a checksum per migration and refuses to run when an applied
one has been edited: the fix for a shipped migration is a new migration, never a
rewritten one.

Reference data is seeded from the composed taxonomy rather than from SQL, so
adding a sector's organization types or role categories needs no migration.
`seedReferenceData(client, taxonomy)` writes whatever the registered packs
contributed.

## Inspecting a run

```bash
pnpm admin runs           # recent runs with pages, records, errors
pnpm admin failures       # errors grouped by kind, with an example each
pnpm admin coverage       # organization, record and email counts
pnpm admin organizations  # organizations by level and type
pnpm admin policies       # sources awaiting review or production approval
pnpm admin sample         # lowest-confidence records, with source urls
pnpm admin titles         # titles the composed rule table does not recognize
```

Two review queues exist in the repositories and have no CLI command yet:
`OrganizationRepository.identityReviewQueue()` lists organizations whose
identity was too weakly evidenced to be sure, and
`ComplianceRepository.complaintReviewQueue()` lists complaints that could not be
matched uniquely to a person or whose suppression transaction failed. Complaint
delivery retries must reuse the original idempotency key; the durable complaint
is resumed rather than duplicated. Both queues are worked by a person.

`coverage` takes an optional government level and sector, so
`pnpm admin coverage education` and `pnpm admin coverage federal` are separate
questions with separate denominators.

`apps/api` serves `/health`, `/coverage` and `/records`. It is read-only: it
rejects every method other than GET, and has no route that sends, exports around
suppression, or mutates anything. Every data route requires the authenticator
provided by its production entry point. Record reads also accept only an active,
human-approved purpose from `export_purposes`; none is created implicitly.

## Reading a crawl result

Each run records its stop reasons. They mean different things:

| Stop                       | Meaning                                  | Action                                                                                                      |
| -------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `completed`                | The frontier emptied                     | None                                                                                                        |
| `blocked_by_source_policy` | No approved policy for the source        | Review and approve the source, or leave it alone                                                            |
| `empty_success`            | Page parsed, nobody on it                | Check whether it is JS-rendered, the wrong adapter, or missing vocabulary                                   |
| `no_progress`              | Pages stopped yielding new people        | Usually correct; check the pager if unexpected                                                              |
| `pagination_loop`          | A sequential pager revisited a page      | Adapter or site issue; check the fixture                                                                    |
| `duplicate_content`        | A body hashed the same as an earlier one | Usually a pager returning the same page                                                                     |
| `page_budget_exhausted`    | Hit a checkpoint slice or hard ceiling   | The worker resumes within the approved target ceiling; otherwise raise it deliberately or narrow the target |
| `blocked_by_robots`        | robots.txt disallowed the path           | Respect it. Do not work around it                                                                           |
| `blocked_by_source`        | 401/403/429 or a challenge page          | Respect it. Record it and move on                                                                           |

## Failure response

`policy_hold` is not an error: it is the gate working, and the response is a
source review, not a retry. `unsupported_platform` is a coverage gap, and a real
platform appearing repeatedly justifies an adapter. `blocked_by_source` and
`robots_disallowed` are final. `network` and `timeout` are already retried twice
with backoff; if they persist, the site is down or slow, not blocking us.

## Orchestration

Crawling runs in the Node worker, never in an orchestrator. n8n, if used, would
start jobs and receive completion events over webhooks; it would not fetch
pages.

Large directories remain one durable job and crawl run. The worker saves the
page's normalized records and provenance before advancing its frontier, then
releases a healthy job after each 250-page slice. Another lease can resume it
without refetching earlier pages, and a process death cannot strand records
behind an advanced checkpoint. A job is not marked complete while its checkpoint
still has pending tasks. Continuations are bounded by the approved target ceiling
and run expiry; hard budget exhaustion is recorded as partial failure rather than
retried forever. Ingestion errors, boundary drops and collected-record counts are
carried in the checkpoint across slices, so the final run and batch status reflect
the whole crawl rather than only the last lease.

`N8N_WEBHOOK_URL` is named in `.env.example` and **nothing reads it**. No code
path posts a webhook. The same is true of any other variable in
`.env.example` that this documentation does not show being read: naming a
variable is not wiring it.

## Cost

The Blueprint uses paid Starter compute for the web service and worker. Browser
rendering adds no separate Playwright or Chromium license fee, but its higher
memory use can require a larger worker plan. PostgreSQL and private object
storage also have provider-specific hosting costs. No Redis or Render Key Value
instance is required. The only optional per-address application provider is
email validation, and the default is a no-op that cannot spend anything.
`ValidationProviderInfo.billable` marks a provider that bills per address, and
`email_validation_results` records the provider and request id per check so
spend is attributable.

## Before a production crawl

See `CRAWLING_POLICY.md` and `SOURCE_POLICY_REVIEW.md`. In short: verified
sources, approved source policies, a real user agent with a reachable policy
page, a small approved sample first, read the failures, then widen. Not before.

For multi-state roster preparation, full collection runs, browser installation,
worker concurrency, and streaming exports, see `STATEWIDE_COLLECTION.md`.

## Supplied contact files, reports and sendable lists

One command, `pnpm contacts`, and a required `DATABASE_URL`. No database is ever
chosen implicitly. Original files stay in private storage and are never
committed.

A database that existed before migration 0022 needs the migrations and then its
reference data seeded again, which adds the new organization type:

```bash
DATABASE_URL=... pnpm db:migrate
DATABASE_URL=... pnpm contacts seed-reference
```

### Load a contact file

```bash
DATABASE_URL=... pnpm contacts import ./people.csv \
  --artifact-id supplier-2026-12 --verified-on 2026-12-01 --by "your name"
```

This reads only. It reports what would be created, matched, updated and set
aside. Add `--apply` to write.

**First remove footer lines, totals and section headings from the file.** A line
of one or two cells beside a full row looks like the other half of a row cut in
two. The import then sets aside that line and the real person beside it, both as
`fewer_values_than_columns` in the quarantine file, and still exits zero. Blank
lines and lines of only spaces are fine.

Before applying, read `matchedUnderAnotherName`. Those employers share a mail
domain with a stored employer of the same kind that has another name. It can be
one employer written two ways, or two employers on one mail system, and the file
does not say which. Their rows are set aside until you answer for the whole file:

- `--accept-name-matches`: every one listed is the stored employer.
- `--keep-name-matches-apart`: none is. Each becomes an employer of its own,
  flagged for review.

Load the same file again with the answer and the waiting rows are picked up. The
answer is not remembered, so the next file asks again for an accepted match.
Employers of different kinds are never matched, whatever domain they share.
Employers that are new and arrive together in one file are kept apart without
asking.

- `--artifact-id` is a name you choose for this file. It can never name a
  different file later.
- `--verified-on` is the day the address checks were run. The file does not say,
  so find out. Never guess it: it decides which result is the newest.
- `--archive-key` records where the original is kept in private storage. It is
  fixed at the first load, so give it then.
- `--note` is stored with the file.
- `--include-without-email` also keeps people with no address. Without it they
  are skipped and counted.

Rows that cannot be stored go to a quarantine file beside the original, with a
row number, counted from the first row after the header and skipping blank lines,
and a reason. It holds
no personal data. The main reasons:

| Reason                                                  | What to do                                                                                                                                                                                                                                          |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `personal_mail_domain`                                  | Nothing. A personal mailbox is out of scope                                                                                                                                                                                                         |
| `name_not_published_and_schema_requires_one`            | Wait for the schema change in `BACKLOG.md`, then load the file again                                                                                                                                                                                |
| `unknown_vertical_label`                                | Add the label to the sector pack's supplier labels                                                                                                                                                                                                  |
| `organization_domain_matches_several`                   | Several stored employers use this mail domain under other names. If this one is none of them, use `--keep-name-matches-apart`, which answers for the whole file. If two stored ones are duplicates, settle those first                              |
| `organization_name_matches_several`                     | The same                                                                                                                                                                                                                                            |
| `organization_domain_and_name_disagree`                 | The employer is stored, and its people now use a mail domain that belongs to another stored one. Neither flag settles it. If they really share it, add the domain to `email_domains` of the named employer and load again. No command does that yet |
| `address_domain_belongs_to_another_organization`        | The same                                                                                                                                                                                                                                            |
| `address_held_by_several_people`                        | Settle the duplicate people                                                                                                                                                                                                                         |
| `organization_matched_under_another_name`               | Answer with one of the two flags above, then load the file again                                                                                                                                                                                    |
| `published_name_differs_from_stored`                    | The address may belong to somebody new. Nothing about the stored person changed. Check who holds it                                                                                                                                                 |
| `worked_out_name_differs_from_stored`                   | The same. The file worked the name out from the address                                                                                                                                                                                             |
| `fewer_values_than_columns`, `more_values_than_columns` | The row is cut by a line break, or has an unquoted comma. Correct the file and load it under a new id                                                                                                                                               |
| `row_holds_other_rows`                                  | Correct the quotation mark or comma and load the file under a new id                                                                                                                                                                                |
| `value_cannot_be_stored`, `value_too_long`              | Correct the value. A NUL character, a page address over 2,000 bytes or anything else over 1,000                                                                                                                                                     |
| `state_not_recognized`                                  | Correct the `state` column. It takes a two letter code or the full name of a state or the District of Columbia                                                                                                                                      |
| `source_page_missing_or_not_a_web_address`              | Ask the supplier for the page. See the accepted forms below                                                                                                                                                                                         |
| `source_page_prohibited_by_policy`                      | Nothing. The policy stands                                                                                                                                                                                                                          |

`source_url` is a web address, or a web address after one of two notes on how the
supplier got the page: `live:` or
`commoncrawl:<crawl id>:<capture time, 14 digits, UTC>:`. The address after the
note is used as the source page and checked like any other. The whole value is
kept in `value_raw` of the `source_page_url` observation.

The verification result of a row that is set aside can only take an address
further from a list. It never makes one more sendable than it would be without
that row, at any employer and in whatever order files are loaded, and it never
counts toward a domain verdict. When one file lists an address more than once
with different results, the least sendable one stands.

`loweredByRowsSetAside` counts addresses whose check allowed an export before the
file and does not after it, because of a row set aside. A dry run reports it too.
**Read it before `--apply`**: a whole file with a wrong label and bad results
can take everybody off the lists and still exit zero. To recover, load a file
with the right results and a later `--verified-on` than the bad one, for checks
that were really run later. One with the same date does not restore them.

A stored person keeps their name, title and unit when a row at their address
names somebody else, whether the file read that name on a page or worked it out.
Case, spacing, punctuation, accents, and a middle name, initial or suffix that
only one side has do not count as a difference. A short form does: Bob and
Robert, or A. and Ada, are set aside. **The stored person stays exportable**
under the stored name until somebody decides, although the mailbox may have
passed on. `contacts suppress --email` keeps the address out. No command here
lifts that again.

Line endings can be Windows, Unix or old Mac. A file is refused when a column is
missing or named twice, or when it has no rows.

One stray quotation mark can turn thousands of rows into one. That row is set
aside as `row_holds_other_rows` and the rows inside it are not read at all.
`rowsPossiblyMissing` counts the line breaks inside such rows, which is about how
many are missing. Above zero the command exits with an error, in a dry run too,
and the file is not marked complete. The other rows are stored. Correct the file
and load it under a new id. A title or another value that honestly runs over
several lines loads as usual. The line is drawn at a value with a line break that
also holds an `@`, a web address or as many commas as a whole row, or a line
break in a row with more values than columns. A line break before or after a
single word, such as one address, is ignored.

A row that leaves off empty values at its end is read as if they were there. Two
neighbouring rows that are together exactly one row long are the halves of a row
cut by a line break: both are set aside as `fewer_values_than_columns`, and so is
a row that ends before the `email` column.

If a batch cannot be written the command stops and names the rows in it. Nothing
from those rows is stored and everything before them is.

A run that stops part way is finished by running the same command again. Loading
a finished file again changes nothing that is stored, though it can add rows that
were quarantined the first time. A later file updates title, unit and
verification and adds to the verification history. A file older than what is
stored adds history only.

After a large first import, make sure the database has gathered statistics before
the first export. Until then an export can be many times slower and can run into
the 120 second limit. A hosted server normally does this by itself soon after a
load: `last_analyze` or `last_autoanalyze` in `pg_stat_user_tables` is then set
for `people`, `employment_assignments`, `email_addresses` and
`email_validation_results`. If not, run `analyze;` as the owner of the tables.
The import does not do it, because PostgreSQL skips tables the role does not own
with only a warning, and the import would then report a step that did not happen.

### Domains that refuse address checks

```bash
DATABASE_URL=... pnpm contacts verdicts list
DATABASE_URL=... pnpm contacts verdicts evaluate --by "your name"
DATABASE_URL=... pnpm contacts verdicts record --domain example.org --reason "..." --by "your name"
DATABASE_URL=... pnpm contacts verdicts revoke --domain example.org --reason "..." --by "your name"
```

The rule also runs by itself after every applied import, for the domains in that
file. A revoked domain stays revoked until somebody records it again.

### Load a contact report

```bash
DATABASE_URL=... pnpm contacts report ./report.csv --reported-by "system name" --by "your name"
```

CSV or NDJSON (by file extension `.ndjson` or `.jsonl`) with `address`,
`timestamp` and `kind`, named exactly so. This writes at once: there is no dry
run, because an opt-out should not wait for a second command. Loading it again is
safe.

**`kind` is `contacted`, `bounced`, `opted_out` or `complained`, in any case.
Anything else, such as `delivered` or `opened`, fails the run**, because a word
the store does not know could be a stop. Leave such events out of the report.

A time is `2026-12-30T09:00:00Z` or has an offset such as `-06:00`. A space may
stand for the `T`. A date alone means midnight UTC. A time without a zone is not
used: a `contacted` row with one is not recorded, so that person would not rest.

Only those three columns are read. A stop stated anywhere else, such as in a
note, is not seen. An exit code of zero means every row was used: each stop
suppressed the address in its row, each contact was recorded, and no row was
found that could hide another one. A stop already on record is not applied twice,
so one an operator revoked stays revoked.

Any other exit code means some rows were not used as written. Everything readable
was still applied. The quarantine file lists the rows with a reason:

- Reasons ending in `_on_a_stop_request` are rows that are, or may hide, a stop.
  `possibleStopsNotApplied` counts them, and while there is one the file is never
  marked complete:
  - `address_not_usable`: no address, or two different ones in the field. Nobody
    was suppressed.
  - `address_not_clear`: it may be a damaged form of another address, such as
    `'ada@`, `=ada@` or `bounce+ada=example.org@`. It was suppressed as written.
    Find out whose it is. When somebody in the store has exactly that address it
    is an ordinary stop and not listed.
  - `kind_not_known`, `line_not_readable`.
  - `line_break_in_a_value`: a stray quotation mark may have hidden the rows that
    follow. An honest line break in a note looks the same, so take those out.
  - `more_values_than_columns`: an unquoted comma may have shifted the values.

  For the last two, a stop the row does state is applied as well, and a contact
  it states is not recorded.

- `timestamp_not_usable`, `contacted_in_the_future` and `address_not_usable` are
  `contacted` rows that were not recorded.

Suppress what is listed by hand, or correct the file and load it as a new one.
The original file keeps failing. Rows that were already applied count once.

- `failedComplaints` above zero: load the same file again.
- A file with no rows, or without exactly one of each column, is refused before
  anything is recorded. The corrected file can use the same `--artifact-id`.

**Look at `stopsForAddressesNotHeld` even when the exit code is zero.** It counts
stops for addresses nobody here holds. That is normal for addresses from
elsewhere. It is also how a damaged address that looks ordinary shows up, such as
`20ada.reed@` or `bounces-ada.reed-example.org@relay.example.org`: that form is
suppressed and the real person is not. A count that is high for the file is worth
a look at the addresses.

`Name <address>` is read as the address, and a dot after the domain is ignored. A
stop is applied even when its time cannot be read. It is then dated when the file
was first loaded, the suppression entry or complaint says so, and
`stopsWithUnreadableTime` counts it. `complaintsToReview` are in the complaint
review queue.

### Suppress one address or domain

```bash
DATABASE_URL=... pnpm contacts suppress --email person@example.org --reason "..." --by "your name"
DATABASE_URL=... pnpm contacts suppress --domain example.org --reason "..." --by "your name"
```

### Export the sendable people of one state

```bash
DATABASE_URL=... pnpm contacts export --state TX --purpose <approved-purpose> \
  --output ./tx.csv --by "your name" --limit 5000 --min-rest-days 30
```

The purpose has to be approved already, as for every other export. No migration
or command here approves one, and the production blockers in `BACKLOG.md` still
apply. Never contacted people come first, then those contacted longest ago.
`--status` narrows the result to some of `valid`, `accept_all` and `unknown` and
cannot widen it. `--organization` takes an organization id. An employer with
locations in more than one state is left out unless the person's own work
location is recorded.

An address is judged by its newest result at any employer that holds it. Somebody
recorded at several employers is offered once, for the job seen most recently.

The file is written to a `.partial` name. When the last row is in it every
address is checked again against suppression and the newest results. If one
fails, or the file cannot be written, the partial file is removed, the export is
marked failed and the command says so: run it again. Otherwise it is moved into
place, and `suppression_checked_at` is the time of that last check.
Take a fresh export for each use: a list does not learn about later opt-outs. Until a
contact report comes back, the store does not know a list was used, so a second
export offers the same people again.

## Replaying legacy Texas contact exports

Legacy accepted-contact NDJSON can be checked without pretending that it is a
saved web page:

```bash
DATABASE_URL=... pnpm texas:legacy-contacts -- ./legacy-contact-manifest.json
```

The manifest has `schemaVersion`, a stable `artifactId`, a truthful artifact
`createdAt`, a separate latest-source `contentCutoffAt`, the `texas-education`
jurisdiction, and one or more `{ path, sha256 }` file entries.
Inputs may be `.jsonl` or streaming `.jsonl.gz`; compressed artifacts are
recorded as `application/gzip`. The default is a dry run. It verifies each file's
hash, exact-matches the published district and school pair to the organization
spine, and writes separate quarantine and revalidation NDJSON files. Personal,
malformed, inferred, unnamed, out-of-state, unmatched, and ambiguous rows never
enter the people tables. A checkpoint is replaced atomically after each line,
so the same command resumes rather than starting the file over.

`--seed-revalidation` creates idempotent pending crawl targets for the accepted
rows' human-viewable directory URLs. It does not run those targets. A live crawl
still needs the normal source policy and approved-run gates.

`--apply` imports accepted rows as `file_import` evidence. Every manifest file
must then include either an `archiveStorageKey` for a private durable copy or an
immutable GitHub git-blob API `archiveUrl`. Canonical person, assignment, and
email rows cite that archived accepted artifact, so a source suppression applies
to every imported row. A paired `source_page_url` observation retains the
human-viewable directory page for each record and email without manufacturing a
web-page version that was never captured. Separate typed observations retain
the safe import fields. Replaying the same checksummed manifest is idempotent.

The manifest also binds the originating workbook checksum and a deterministic
approved-domain allowlist checksum. Import refuses a directory URL outside that
allowlist, even when the district and school names match exactly.

For a one-time hosted import when the worker has no interactive shell, set the
collector's non-secret `STARTUP_LEGACY_CONTACT_IMPORT_ARTIFACT_ID` environment
variable to the manifest's exact `artifactId`. The worker start command runs the
startup importer before the crawl daemon. An absent or empty value disables it;
boolean-like values and IDs for any other artifact fail closed.

The startup path verifies the manifest, accepted artifact hash, approved-domain
allowlist hash, durable archive reference, every row, and every exact
organization match before its first write. It does not create quarantine or
checkpoint files. Instead, it counts the artifact's append-only
`legacy_artifact_id` observations in PostgreSQL. A matching count skips an
already completed import, while an interrupted import safely replays
idempotent batches and verifies the same database count before the crawler may
start. Partial restarts load only the completed record keys for that exact
artifact and skip them instead of replaying their writes. The worker logs
aggregate preflight and import progress without names, emails, or other row
content. After a successful import, remove the environment variable and redeploy
so ordinary restarts do not spend time re-reading the bundle.

The bundle's organization website, campus location label, city, county, state,
and grade range fields come from the exact matched row of that approved
workbook. `location_published` is the canonical campus name because the source
workbook contains no street-address field. Missing workbook values stay empty.

The checked Texas bundle is in `data/texas/legacy-contacts`. It contains 96,077
production-accepted rows from Batch 1 and Batch 2, a ten-row fixture, its
deterministic builder, approved-domain allowlist, summary, checksums, and the
ready-to-run manifest. One malformed address retained in the immutable source
artifact is excluded by exact line hash. No quarantined contact rows are checked
into that directory.

Rebuild it only from the approved workbook and audited inputs, supplying the
actual artifact creation time explicitly. Reuse the same value only when
reproducing the same artifact bytes:

```bash
python data/texas/legacy-contacts/build_import_bundle.py \
  --workbook /path/to/TX_School_Websites_by_Location.xlsx \
  --batch1 /path/to/staff_records.jsonl \
  --batch2 /path/to/accepted_records.jsonl \
  --output data/texas/legacy-contacts \
  --artifact-created-at 2026-09-11T19:29:39Z
```

After the accepted artifact is imported, prepare the remaining school websites
inside an existing Texas education collection project with a dry run first:

```bash
DATABASE_URL=... pnpm texas:seed-uncovered-campuses -- \
  data/texas/legacy-contacts/legacy-contact-manifest.json \
  <collection-project-uuid>
```

The plan counts schools as covered only when that school has a person carrying
this manifest's exact `legacy_artifact_id` observation. Before applying, it
verifies the checksummed artifact files and refuses to seed unless PostgreSQL
contains exactly the same number of observations for that artifact. It rejects
missing or malformed websites and every hostname outside the checksummed
workbook allowlist. Applying
the plan requires `--apply --actor <operator>` and creates only idempotent
`pending` organization-site targets with the website source document as
provenance. It does not create or approve a batch, approve a source policy,
enqueue work, start a worker, or contact a website. Review the resulting source
manifest and use the normal finite-run approval screen before collection.

### One-time hosted collection release

A hosted worker can create one approved, expiring collection run at startup when
interactive console access is unavailable. Set all four values on the worker:

- `STARTUP_COLLECTION_PROJECT_ID`: exact collection project UUID.
- `STARTUP_COLLECTION_APPROVED_BY`: named human approver.
- `STARTUP_COLLECTION_APPROVAL_NOTE`: unique, specific approval note.
- `STARTUP_COLLECTION_EXPIRES_AT`: ISO timestamp within the next 31 days.

The worker uses the normal `createApprovedRun` path, snapshots the project scope,
creates finite jobs, and writes the existing collection approval audit event. A
restart with the same project and approval note reuses the existing batch rather
than creating duplicate work. Clear the four variables after the batch exists.
