/**
 * Measures the contact store on made up people.
 *
 *   pnpm contacts:benchmark [rows]
 *
 * Runs against an embedded database in a temporary directory and never reads
 * DATABASE_URL. Every name is invented and every address is under example.org.
 */
import { createWriteStream, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { buildTaxonomy } from '@public-workforce/crawler-worker';
import { csvRow } from '@public-workforce/core';
import {
  ExportPurposeRepository,
  PGliteClient,
  SendableExportRepository,
  loadMigrations,
  migrate,
  seedReferenceData,
  type SqlClient,
} from '@public-workforce/database';
import {
  CONTACT_FILE_COLUMNS,
  buildContactImportSettings,
  importContactFile,
  importContactReports,
} from '../index.js';

const ROWS = Number(process.argv.slice(2).find((value) => value !== '--') ?? 150_000);
const BACKGROUND_ORGANIZATIONS = 50_000;
const ROWS_PER_EMPLOYER = 250;
const STATES = ['TX', 'TX', 'TX', 'OH', 'GA'];
const MEASURED_TABLES = [
  'people',
  'employment_assignments',
  'email_addresses',
  'email_validation_results',
  'contact_points',
  'organizational_units',
  'organizations',
  'organization_locations',
  'organization_identity_evidence',
  'source_observations',
];

/** The same file every time: a fixed seed, not Math.random. */
let seed = 42;
function random(): number {
  seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
  return seed / 2 ** 32;
}

const TITLES = Array.from({ length: 2_000 }, (_value, index) => {
  const roles = ['Teacher', 'Coordinator', 'Clerk', 'Director', 'Analyst', 'Technician'];
  return `${roles[index % roles.length] ?? ''} ${Math.floor(index / roles.length)}`;
});

async function writeContacts(path: string, suffix: string): Promise<void> {
  const stream = createWriteStream(path);
  stream.write(`${csvRow([...CONTACT_FILE_COLUMNS])}\n`);
  for (let index = 0; index < ROWS; index += 1) {
    const employer = Math.floor(index / ROWS_PER_EMPLOYER);
    const state = STATES[employer % STATES.length] ?? 'TX';
    const hasEmail = random() > 0.11;
    const roll = random();
    // Two in five mail servers refuse to say, as real ones do.
    const refuses = employer % 5 < 2;
    const result = refuses
      ? roll < 0.97
        ? 'catch_all'
        : 'ok'
      : roll < 0.85
        ? 'ok'
        : roll < 0.95
          ? 'unknown'
          : 'invalid';
    const values: Record<(typeof CONTACT_FILE_COLUMNS)[number], string> = {
      state,
      vertical: employer % 10 === 0 ? 'Higher Ed' : 'K-12',
      organization: `Employer ${employer}`,
      location: `Town ${employer % 900}`,
      unit: random() < 0.82 ? `Building ${index % 12}` : '',
      first_name: `First${index}`,
      last_name: `Last${index % 5_000}`,
      name: `First${index} Last${index % 5_000}`,
      title: random() < 0.63 ? `${TITLES[index % TITLES.length] ?? ''}${suffix}` : '',
      email: hasEmail ? `p${index}@e${employer}.example.org` : '',
      quality: result === 'ok' ? 'good' : 'risky',
      result: hasEmail ? result : '',
      free: 'false',
      role: random() < 0.02 ? 'true' : 'false',
      phone: random() < 0.29 ? `555-${String(index).padStart(7, '0').slice(-7)}` : '',
      source_url: `https://e${employer}.example.org/people/${Math.floor(index / 20)}`,
      name_source: random() < 0.3 ? 'name-split' : '',
    };
    if (!stream.write(`${csvRow(CONTACT_FILE_COLUMNS.map((column) => values[column]))}\n`))
      await once(stream, 'drain');
  }
  stream.end();
  await once(stream, 'finish');
}

async function writeReport(path: string): Promise<void> {
  const stream = createWriteStream(path);
  stream.write('address,timestamp,kind\n');
  for (let index = 0; index < ROWS; index += 1) {
    const address = `p${index}@e${Math.floor(index / ROWS_PER_EMPLOYER)}.example.org`;
    const roll = random();
    const day = new Date(Date.UTC(2026, 9, 1) + Math.floor(random() * 80) * 86_400_000);
    if (roll < 0.3) stream.write(`${address},${day.toISOString()},contacted\n`);
    else if (roll < 0.31) stream.write(`${address},${day.toISOString()},bounced\n`);
    else if (roll < 0.312) stream.write(`${address},${day.toISOString()},complained\n`);
    else if (roll < 0.315) stream.write(`${address},${day.toISOString()},opted_out\n`);
  }
  stream.end();
  await once(stream, 'finish');
}

async function timed<T>(name: string, rows: number, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const result = await run();
  const seconds = (performance.now() - started) / 1_000;
  process.stdout.write(
    `${name}: ${seconds.toFixed(1)} s, ${Math.round(rows / seconds).toLocaleString('en-US')} rows/s\n`,
  );
  return result;
}

const directory = mkdtempSync(join(tmpdir(), 'contact-benchmark-'));
const database = await PGliteClient.open(join(directory, 'db'));
try {
  const taxonomy = buildTaxonomy();
  await migrate(database, loadMigrations());
  await seedReferenceData(database, taxonomy);
  // Organizations the store already knows, in a tree, so an export that walked
  // all of them per page would show it.
  await database.exec(`
    insert into source_documents (url, url_canonical, url_hash, domain, source_type_code)
    values ('https://b.example.org', 'https://b.example.org', 'b', 'b.example.org', 'other');
    insert into organizations (
      organization_type_code, sector_code, name, name_normalized, identity_tier,
      identity_fingerprint, source_document_id, extraction_method_code
    )
    select 'school_district', 'education', 'Background ' || n, 'background-' || n, 'ambiguous',
           'background:' || n, (select id from source_documents limit 1), 'file_import'
    from generate_series(1, ${BACKGROUND_ORGANIZATIONS}) n;
    insert into organization_locations (organization_id, state_code, source_document_id, extraction_method_code)
    select id, 'TX', source_document_id, 'file_import' from organizations;
    alter table organization_relationships disable trigger organization_relationships_cycle_guard;
    insert into organization_relationships (
      parent_organization_id, child_organization_id, relationship_type_code, source_document_id,
      extraction_method_code
    )
    select parent.id, child.id, (select min(code) from relationship_types where implies_subtree),
           child.source_document_id, 'file_import'
    from organizations child
    join organizations parent
      on parent.name_normalized = 'background-' || (substring(child.name_normalized from 12)::int / 20)
    where child.name_normalized <> parent.name_normalized;
    alter table organization_relationships enable trigger organization_relationships_cycle_guard;
  `);
  await new ExportPurposeRepository(database).approve({
    code: 'benchmark',
    description: 'made up purpose for a benchmark',
    owner: 'benchmark',
    approvedBy: 'benchmark',
  });
  const counts = async (): Promise<Record<string, number>> => {
    const found: Record<string, number> = {};
    for (const table of MEASURED_TABLES) {
      const result = await database.query<{ n: number }>(`select count(*)::int as n from ${table}`);
      found[table] = Number(result.rows[0]?.n ?? 0);
    }
    return found;
  };

  const first = join(directory, 'first.csv');
  const second = join(directory, 'second.csv');
  const report = join(directory, 'report.csv');
  await writeContacts(first, '');
  await writeContacts(second, ' II');
  await writeReport(report);
  const megabytes = (statSync(first).size / 1_048_576).toFixed(0);
  process.stdout.write(
    `${ROWS.toLocaleString('en-US')} rows (${megabytes} MB), node ${process.version}\n`,
  );

  const settings = buildContactImportSettings(taxonomy);
  const load = (filePath: string, artifactId: string, verifiedOn: string, apply: boolean) =>
    importContactFile(database, settings, {
      filePath,
      artifactId,
      verifiedOn,
      apply,
      recordedBy: 'benchmark',
    });
  const before = await counts();
  await timed('dry run', ROWS, () => load(first, 'first', '2026-10-01', false));
  const loaded = await timed('first load', ROWS, () => load(first, 'first', '2026-10-01', true));
  const after = await counts();
  const people = loaded.people.created;
  process.stdout.write(
    `${people.toLocaleString('en-US')} people, ${loaded.offices.created} offices, ${loaded.organizations.created} employers, ${loaded.verdicts?.recorded.length ?? 0} domain verdicts\n`,
  );
  let total = 0;
  for (const table of MEASURED_TABLES) {
    const added = (after[table] ?? 0) - (before[table] ?? 0);
    total += added;
    process.stdout.write(`  ${table}: ${(added / people).toFixed(3)} per person\n`);
  }
  process.stdout.write(`  all rows: ${(total / people).toFixed(2)} per person\n`);

  // A server does this by itself between loads. An embedded database does not.
  await database.exec('vacuum analyze');
  await timed('same file again', ROWS, () => load(first, 'first', '2026-10-01', true));
  const later = await timed('later file, every title changed', ROWS, () =>
    load(second, 'second', '2026-12-01', true),
  );
  process.stdout.write(`${later.assignmentsChanged} assignments changed\n`);
  await database.exec('vacuum analyze');
  const reported = await timed('contact report', ROWS * 0.315, () =>
    importContactReports(database, {
      filePath: report,
      reportedBy: 'benchmark',
      recordedBy: 'benchmark',
    }),
  );
  process.stdout.write(
    `${JSON.stringify(reported.recorded)}, ${reported.suppressionsAdded} suppressions\n`,
  );
  await database.exec('vacuum analyze');

  const exported = async (name: string, limit?: number): Promise<void> => {
    const started = performance.now();
    // The last check is one statement, and a server limits how long one may take.
    let lastCheck = 0;
    const measured: SqlClient = {
      query: async (text, params) => {
        const asked = performance.now();
        const answer = await database.query(text, params);
        if (text.includes('still_sendable')) lastCheck = (performance.now() - asked) / 1_000;
        return answer as never;
      },
    };
    const result = await new SendableExportRepository(measured).stream(
      {
        stateCode: 'TX',
        purpose: 'benchmark',
        requestedBy: 'benchmark',
        ...(limit === undefined ? {} : { limit }),
      },
      () => Promise.resolve(),
    );
    const seconds = (performance.now() - started) / 1_000;
    process.stdout.write(
      `${name}: ${result.rowCount.toLocaleString('en-US')} rows, ${result.pages} pages, ${seconds.toFixed(1)} s, ${(((seconds - lastCheck) * 1_000) / result.pages).toFixed(0)} ms per page, last check ${lastCheck.toFixed(1)} s\n`,
    );
  };
  await exported('export, first 10,000', 10_000);
  await exported('export, whole state');
  const size = await database.query<{ size: string }>(
    'select pg_size_pretty(pg_database_size(current_database())) as size',
  );
  process.stdout.write(`database size ${size.rows[0]?.size ?? ''}\n`);
} finally {
  await database.close();
  rmSync(directory, { recursive: true, force: true });
}
