import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ComplianceRepository,
  EmailDomainVerdictRepository,
  ExportPurposeRepository,
  IngestionRepository,
  SendableExportRepository,
  TABLE_NAMES,
  TestDatabase,
  type SqlClient,
} from '@public-workforce/database';
import { buildTaxonomy } from '@public-workforce/crawler-worker';
import { csvRow, fixedClock, urlHash } from '@public-workforce/core';
import { educationSectorPack } from '@public-workforce/sector-education';
import { runContactsCommand } from './commands.js';
import { importContactFile, type ContactImportSummary } from './import-contacts.js';
import { importContactReports } from './import-reports.js';
import { CONTACT_FILE_COLUMNS } from './prepare-row.js';
import { buildContactImportSettings } from './settings.js';

/** Everybody here is made up, on domains reserved for documentation. */
type Row = Partial<Record<(typeof CONTACT_FILE_COLUMNS)[number], string>>;

const NOW = '2026-12-31T12:00:00.000Z';
const settings = buildContactImportSettings(buildTaxonomy());
let database: TestDatabase;
let directory: string;

beforeEach(async () => {
  database = await TestDatabase.create({ sectors: [educationSectorPack] });
  directory = mkdtempSync(join(tmpdir(), 'contact-store-'));
});
afterEach(async () => {
  await database.close();
  rmSync(directory, { recursive: true, force: true });
});

function person(first: string, last: string, over: Row = {}): Row {
  const email = `${first}.${last}@maple.example.org`.toLowerCase();
  return {
    state: 'TX',
    vertical: 'K-12',
    organization: 'Maple Valley District',
    location: 'Maple',
    unit: 'North Building',
    first_name: first,
    last_name: last,
    name: `${first} ${last}`,
    title: 'Math Teacher',
    email,
    quality: 'good',
    result: 'ok',
    free: 'false',
    role: 'false',
    source_url: `https://maple.example.org/people/${first.toLowerCase()}`,
    ...over,
  };
}

function csv(name: string, rows: readonly Row[]): string {
  const path = join(directory, name);
  const lines = [
    csvRow([...CONTACT_FILE_COLUMNS]),
    ...rows.map((row) => csvRow(CONTACT_FILE_COLUMNS.map((column) => row[column] ?? ''))),
  ];
  writeFileSync(path, `${lines.join('\r\n')}\r\n`);
  return path;
}

async function load(
  filePath: string,
  over: Partial<Parameters<typeof importContactFile>[2]> = {},
): Promise<ContactImportSummary & { rejects: { row: number; reason: string }[] }> {
  const rejects: { row: number; reason: string }[] = [];
  const summary = await importContactFile(
    database,
    settings,
    {
      filePath,
      artifactId: 'file-1',
      verifiedOn: '2026-12-01',
      apply: true,
      recordedBy: 'operator',
      onReject: (entry) => void rejects.push(entry),
      ...over,
    },
    fixedClock(NOW),
  );
  return { ...summary, rejects };
}

/** A fingerprint of every row in every table, so "nothing changed" means nothing. */
async function everything(): Promise<Record<string, string>> {
  const prints: Record<string, string> = {};
  for (const table of TABLE_NAMES) {
    const result = await database.query<{ print: string }>(
      `select count(*) || ':' || coalesce(md5(string_agg(t::text, '|' order by t::text)), '') as print
       from ${table} t`,
    );
    prints[table] = result.rows[0]?.print ?? '';
  }
  return prints;
}

async function sourceDocument(): Promise<string> {
  const url = 'https://records.example.org/list';
  const source = await new IngestionRepository(database).recordSourceDocument({
    url,
    urlCanonical: url,
    urlHash: urlHash(url),
    domain: 'records.example.org',
    sourceTypeCode: 'other',
    httpStatus: 200,
    contentHash: 'a',
    contentType: 'text/html',
    storageKey: null,
    robotsAllowed: null,
    robotsPolicyNote: null,
    crawlRunId: null,
    retrievedAt: '2026-01-01T00:00:00.000Z',
  });
  return source.documentId;
}

async function organization(input: {
  name: string;
  domains?: string[];
  state?: string;
  type?: string;
}): Promise<string> {
  const documentId = await sourceDocument();
  const inserted = await database.query<{ id: string }>(
    `insert into organizations (
       organization_type_code, sector_code, name, name_normalized, email_domains, identity_tier,
       identity_fingerprint, source_document_id, extraction_method_code, confidence
     ) values ($1, 'education', $2, $3, $4, 'ambiguous', $5, $6, 'file_import', 1) returning id`,
    [
      input.type ?? 'school_district',
      input.name,
      input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      input.domains ?? [],
      `test:${input.name}:${(input.domains ?? []).join()}:${Math.random()}`,
      documentId,
    ],
  );
  const id = inserted.rows[0]?.id ?? '';
  await database.query(
    `insert into organization_locations (
       organization_id, state_code, is_primary, source_document_id, extraction_method_code
     ) values ($1, $2, true, $3, 'file_import')`,
    [id, input.state ?? 'TX', documentId],
  );
  return id;
}

describe('loading a supplied contact file', () => {
  it('writes nothing in a dry run and reports what the real run then does', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { phone: '(555) 010-0001' }),
      person('Ben', 'Stone', { unit: 'South Building' }),
      person('Cy', 'Vale', { email: '' }),
      person('Office', 'Desk', { email: 'desk@maple.example.org', role: 'true' }),
    ]);
    const before = await everything();
    const dry = await load(file, { apply: false });
    expect(await everything()).toEqual(before);

    const applied = await load(file);
    const comparable = ({ mode: _mode, verdicts: _verdicts, ...rest }: ContactImportSummary) =>
      rest;
    expect(comparable(applied)).toEqual(comparable(dry));
    expect(applied).toMatchObject({
      rows: 4,
      skippedWithoutEmail: 1,
      quarantined: 0,
      people: { created: 2, alreadyHeld: 0 },
      offices: { created: 1, alreadyHeld: 0 },
      units: { created: 2 },
      organizations: { created: 1 },
      phonesAdded: 1,
      validationResultsAdded: 3,
    });
  });

  it('keeps the file as one source and the page of each person beside them', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed', { name_source: 'name-split' })]), {
      operatorNote: 'first delivery',
      archiveKey: 'private/a.csv',
    });
    const file = await database.query<Record<string, unknown>>(
      `select f.*, v.storage_key, v.content_hash from supplied_files f
       join source_document_versions v on v.id = f.source_document_version_id`,
    );
    expect(file.rows).toHaveLength(1);
    expect(file.rows[0]).toMatchObject({
      artifact_id: 'file-1',
      operator_note: 'first delivery',
      storage_key: 'private/a.csv',
      row_counts: { rows: 1, quarantined: 0 },
    });
    expect(file.rows[0]?.['sha256']).toBe(file.rows[0]?.['content_hash']);
    const documentId = file.rows[0]?.['source_document_id'];
    for (const table of [
      'organizations',
      'organization_locations',
      'organizational_units',
      'people',
      'employment_assignments',
      'email_addresses',
    ])
      expect(await database.count(table, 'source_document_id = $1', [documentId]), table).toBe(1);

    const observed = await database.query(
      `select entity_type, field, value_normalized from source_observations order by field`,
    );
    expect(observed.rows).toEqual([
      { entity_type: 'person', field: 'name_source', value_normalized: 'name-split' },
      {
        entity_type: 'person',
        field: 'source_page_url',
        value_normalized: 'https://maple.example.org/people/ada',
      },
    ]);
  });

  it('maps every verification result and records where it came from', async () => {
    await load(
      csv('a.csv', [
        person('Ada', 'Reed', { result: 'ok', quality: 'good' }),
        person('Ben', 'Stone', { result: 'catch_all', quality: 'risky' }),
        person('Cy', 'Vale', { result: 'unknown', quality: 'risky' }),
        person('Di', 'West', { result: 'invalid', quality: 'bad' }),
      ]),
    );
    const results = await database.query(
      `select ea.address_normalized as address, ea.validation_status, r.status, r.provider,
              r.provider_request_id, r.raw, r.validated_at::date::text as on_day
       from email_addresses ea
       join email_validation_results r on r.id = ea.latest_validation_result_id
       order by 1`,
    );
    expect(results.rows).toEqual(
      [
        ['ada.reed', 'valid', 'good'],
        ['ben.stone', 'accept_all', 'risky'],
        ['cy.vale', 'unknown', 'risky'],
        ['di.west', 'invalid', 'bad'],
      ].map(([local, status, quality]) => ({
        address: `${local}@maple.example.org`,
        validation_status: status,
        status,
        provider: 'supplied_file',
        provider_request_id: 'file-1',
        raw: { quality, free: false, role: false, artifactId: 'file-1' },
        on_day: '2026-12-01',
      })),
    );
  });

  it('sets aside every row it cannot store, with its number and a reason', async () => {
    const loaded = await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('B', 'One', { email: 'b.one@mail.example.net', free: 'true' }),
        person('B', 'Two', { email: 'b.two@gmail.com' }),
        person('B', 'Three', { vertical: 'Parks' }),
        person('B', 'Four', { state: 'Texass' }),
        person('B', 'Five', { organization: '' }),
        person('B', 'Six', { source_url: '' }),
        person('B', 'Seven', { result: 'maybe' }),
        person('B', 'Eight', { email: 'not an address' }),
        person('B', 'Nine', { role: 'perhaps' }),
        person('Ada', 'Reed'),
        person('Eve', 'Hart', { name_source: 'derived-from-email(pattern)' }),
        person('Flo', 'Ives', { name_source: 'matched-same-email' }),
      ]),
    );
    expect(loaded.rejects.sort((a, b) => a.row - b.row)).toEqual([
      { row: 2, reason: 'personal_mail_domain' },
      { row: 3, reason: 'personal_mail_domain' },
      { row: 4, reason: 'unknown_vertical_label' },
      { row: 5, reason: 'state_not_recognized' },
      { row: 6, reason: 'organization_missing' },
      { row: 7, reason: 'source_page_missing_or_not_a_web_address' },
      { row: 8, reason: 'verification_result_not_understood' },
      { row: 9, reason: 'email_not_an_address' },
      { row: 10, reason: 'flag_not_understood' },
      { row: 11, reason: 'address_repeated_in_file' },
      { row: 12, reason: 'name_not_published_and_schema_requires_one' },
      { row: 13, reason: 'name_not_published_and_schema_requires_one' },
    ]);
    expect(await database.count('people')).toBe(1);
    expect(loaded.quarantined).toBe(12);
    expect(loaded.quarantinedByReason['personal_mail_domain']).toBe(2);
  });

  it('takes a state by code or full name and stores the code', async () => {
    const states = ['Alaska', 'alaska ', 'AK', 'ak', 'District of Columbia', 'Alask', 'ZZ', ''];
    const loaded = await load(
      csv(
        'a.csv',
        states.map((state, index) =>
          person(`P${index}`, 'Reed', {
            state,
            ...(state.startsWith('District')
              ? { organization: 'Plum District', email: 'p@plum.example.org' }
              : {}),
          }),
        ),
      ),
    );
    expect(loaded.rejects).toEqual(
      [6, 7, 8].map((row) => ({ row, reason: 'state_not_recognized' })),
    );
    expect(loaded.people.created).toBe(5);
    const stored = await database.query(
      `select org.name, loc.state_code from organization_locations loc
       join organizations org on org.id = loc.organization_id order by 1`,
    );
    expect(stored.rows).toEqual([
      { name: 'Maple Valley District', state_code: 'AK' },
      { name: 'Plum District', state_code: 'DC' },
    ]);
  });

  it('reads the page behind a note on how it was got, and keeps the note', async () => {
    const page = 'https://www.example.org/staff';
    const capture = `commoncrawl:CC-MAIN-2024-51:20241206040714:${page}`;
    const refused = [
      `commoncrawl:CC-MAIN-2024-51:20241306040714:${page}`,
      `commoncrawl:CC-MAIN-2024-51:20240230040714:${page}`,
      `commoncrawl:CC-MAIN-2024-51:2024120604:${page}`,
      `commoncrawl:20241206040714:${page}`,
      `archive:${page}`,
      `live:live:${page}`,
      'live:ftp://example.org/staff',
      'live:',
      `live: ${page}`,
      'commoncrawl:CC-MAIN-2024-51:20241206040714:javascript:alert(1)',
    ];
    const loaded = await load(
      csv(
        'a.csv',
        [`live:${page}`, capture, ...refused].map((source_url, index) =>
          person(`P${index}`, 'Reed', { source_url }),
        ),
      ),
    );
    expect(loaded.rejects).toEqual(
      refused.map((_, index) => ({
        row: index + 3,
        reason: 'source_page_missing_or_not_a_web_address',
      })),
    );
    const observed = await database.query(
      `select value_raw, value_normalized from source_observations
       where field = 'source_page_url' order by value_raw`,
    );
    expect(observed.rows).toEqual([
      { value_raw: capture, value_normalized: page },
      { value_raw: `live:${page}`, value_normalized: page },
    ]);
  });

  it('never stores a worked out name, and still updates somebody already published', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const later = await load(
      csv('b.csv', [
        person('Ada', 'Reed', {
          name_source: 'derived-from-email(pattern)',
          title: 'Principal',
        }),
      ]),
      { artifactId: 'file-2', verifiedOn: '2026-12-20' },
    );
    expect(later.quarantined).toBe(0);
    const held = await database.query(
      `select p.full_name_published, p.first_name, p.last_name, emp.title_published
       from people p join employment_assignments emp on emp.person_id = p.id`,
    );
    expect(held.rows).toEqual([
      {
        full_name_published: 'Ada Reed',
        first_name: 'Ada',
        last_name: 'Reed',
        title_published: 'Principal',
      },
    ]);
  });

  it('holds an office address with no person behind it', async () => {
    await load(
      csv('a.csv', [
        person('Main', 'Desk', { email: 'desk@maple.example.org', role: 'true' }),
        person('', '', {
          name: 'Payroll',
          email: 'pay@maple.example.org',
          name_source: 'department-label',
        }),
      ]),
    );
    expect(await database.count('people')).toBe(0);
    const offices = await database.query(
      'select person_id, classification, validation_status from email_addresses',
    );
    expect(offices.rows).toEqual([
      { person_id: null, classification: 'general_inbox', validation_status: 'valid' },
      { person_id: null, classification: 'general_inbox', validation_status: 'valid' },
    ]);
  });

  it('tells two people with one name apart by address', async () => {
    await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('Ada', 'Reed', { email: 'areed2@maple.example.org' }),
      ]),
    );
    expect(await database.count('people', `full_name_published = 'Ada Reed'`)).toBe(2);
  });

  it('reuses the person who already holds the address, however they were identified', async () => {
    const organizationId = await organization({
      name: 'Maple Valley District',
      domains: ['maple.example.org'],
    });
    const documentId = await sourceDocument();
    const held = await new IngestionRepository(database).ingestPerson({
      organizationId,
      organizationalUnitId: null,
      dutyLocationId: null,
      fullNamePublished: 'Ada M. Reed',
      nameParts: {
        prefix: null,
        firstName: 'Ada',
        middleName: 'M.',
        lastName: 'Reed',
        suffix: null,
      },
      identityKey: `${organizationId}|reed-ada`,
      recordKey: 'record-1',
      titlePublished: 'Aide',
      titleNormalized: 'Aide',
      roleCategoryCode: 'other',
      jobFamilyCode: 'unknown',
      seniorityCode: 'unknown',
      specialty: null,
      normalizationMethod: 'rule_table',
      normalizationRuleSource: null,
      taxonomyVersion: '1',
      normalizationConfidence: 0.5,
      departmentPublished: null,
      sourceDocumentId: documentId,
      crawlRunId: null,
      extractionMethod: 'file_import',
      confidence: 0.9,
      observedAt: '2026-06-01T00:00:00.000Z',
      emails: [
        {
          address: 'ada.reed@maple.example.org',
          addressNormalized: 'ada.reed@maple.example.org',
          domain: 'maple.example.org',
          localPart: 'ada.reed',
          classification: 'published',
          obfuscation: 'none',
          sourceValue: 'ada.reed@maple.example.org',
        },
      ],
    });
    const loaded = await load(csv('a.csv', [person('Ada', 'Reed')]));
    expect(loaded.people).toEqual({ created: 0, alreadyHeld: 1 });
    expect(loaded.assignmentsChanged).toBe(1);
    const people = await database.query(
      `select p.id, p.identity_key, p.full_name_published, emp.title_published
       from people p join employment_assignments emp on emp.person_id = p.id`,
    );
    expect(people.rows).toEqual([
      {
        id: held.personId,
        identity_key: `${organizationId}|reed-ada`,
        full_name_published: 'Ada M. Reed',
        title_published: 'Math Teacher',
      },
    ]);
  });

  it('changes nothing at all when the same file is loaded again', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { phone: '555-010-0001' }),
      person('Ben', 'Stone', { unit: '' }),
      person('Main', 'Desk', { email: 'desk@maple.example.org', role: 'true' }),
      person('Eve', 'Hart', { name_source: 'derived-from-email(pattern)' }),
    ]);
    await load(file);
    const before = await everything();
    const again = await load(file);
    expect(again.alreadyImported).toBe(true);
    expect(again).toMatchObject({
      people: { created: 0, alreadyHeld: 2 },
      offices: { created: 0, alreadyHeld: 1 },
      assignmentsChanged: 0,
      validationResultsAdded: 0,
      phonesAdded: 0,
    });
    expect(await everything()).toEqual(before);
  });

  it('a later file moves title, unit and verification and adds to the history', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    await load(
      csv('b.csv', [
        person('Ada', 'Reed', { title: 'Principal', unit: 'South Building', result: 'unknown' }),
        person('Ben', 'Stone', { title: '', unit: '' }),
      ]),
      { artifactId: 'file-2', verifiedOn: '2026-12-20' },
    );
    const now = async () =>
      (
        await database.query(
          `select p.first_name, emp.title_published, unit.name as unit, ea.validation_status,
                  (select count(*)::int from email_validation_results r
                   where r.email_address_id = ea.id) as results
           from people p join employment_assignments emp on emp.person_id = p.id
           join organizational_units unit on unit.id = emp.organizational_unit_id
           join email_addresses ea on ea.employment_assignment_id = emp.id order by 1`,
        )
      ).rows;
    const expected = [
      {
        first_name: 'Ada',
        title_published: 'Principal',
        unit: 'South Building',
        validation_status: 'unknown',
        results: 2,
      },
      {
        first_name: 'Ben',
        title_published: 'Math Teacher',
        unit: 'North Building',
        validation_status: 'valid',
        results: 2,
      },
    ];
    expect(await now()).toEqual(expected);

    // An older file arriving late is history, not news.
    await load(csv('c.csv', [person('Ada', 'Reed', { title: 'Aide', result: 'invalid' })]), {
      artifactId: 'file-0',
      verifiedOn: '2026-11-01',
    });
    expect(await now()).toEqual([{ ...expected[0], results: 3 }, expected[1]]);
  });

  it('finishes a run that stopped part way', async () => {
    const rows = Array.from({ length: 6 }, (_value, index) => person(`P${index}`, 'Reed'));
    const file = csv('a.csv', rows);
    await expect(
      load(file, {
        batchSize: 2,
        onProgress: (done) => {
          if (done >= 4) throw new Error('stopped');
        },
      }),
    ).rejects.toThrow('stopped');
    expect(await database.count('people')).toBe(4);
    const resumed = await load(file, { batchSize: 2 });
    expect(resumed.people).toEqual({ created: 2, alreadyHeld: 4 });
    expect(await database.count('people')).toBe(6);
    expect(await database.count('organizations')).toBe(1);
    expect(await database.count('supplied_files', 'completed_at is not null')).toBe(1);
  });

  it('refuses a reused artifact id, a changed date, a future date and a wrong header', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    await expect(load(csv('b.csv', [person('Ben', 'Stone')]))).rejects.toThrow(
      /different contents/,
    );
    await expect(
      load(csv('a.csv', [person('Ada', 'Reed')]), { verifiedOn: '2026-12-02' }),
    ).rejects.toThrow(/recorded as verified on 2026-12-01/);
    await expect(
      load(csv('c.csv', [person('Ada', 'Reed')]), { artifactId: 'x', verifiedOn: '2027-01-05' }),
    ).rejects.toThrow(/future/);
    await expect(
      load(csv('c.csv', [person('Ada', 'Reed')]), { artifactId: 'x', verifiedOn: '2026-02-30' }),
    ).rejects.toThrow(/real date/);
    const bad = join(directory, 'bad.csv');
    writeFileSync(bad, 'state,email\nTX,a@maple.example.org\n');
    await expect(load(bad, { artifactId: 'x' })).rejects.toThrow(/no vertical/);
  });

  it('keeps people without an email only when asked to', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { email: '' }),
      person('Ada', 'Reed', { email: '' }),
      person('Ben', 'Stone', { email: '', name_source: 'derived-from-email(pattern)' }),
    ]);
    expect((await load(file, { apply: false })).skippedWithoutEmail).toBe(3);
    const loaded = await load(file, { includeWithoutEmail: true });
    expect(loaded.people.created).toBe(1);
    expect(loaded.quarantinedByReason).toEqual({
      person_without_email_repeated: 1,
      no_email_and_no_published_name: 1,
    });
    expect(await database.count('email_addresses')).toBe(0);
  });

  it('skips a source page a recorded policy prohibits', async () => {
    await database.query(
      `insert into source_policies (domain, collection_status, commercial_use_status, review_notes)
       values ('maple.example.org', 'prohibited', 'unknown', 'asked us not to')`,
    );
    const loaded = await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('Ben', 'Stone', { source_url: 'live:https://maple.example.org/people/ben' }),
      ]),
    );
    expect(loaded.quarantinedByReason).toEqual({ source_page_prohibited_by_policy: 2 });
    expect(await database.count('organizations')).toBe(0);
  });
});

describe('settling which organization a row means', () => {
  it('matches the mail domain first, then the exact name, and creates the rest for review', async () => {
    const byDomain = await organization({
      name: 'Maple Valley Public District',
      domains: ['maple.example.org'],
    });
    const byName = await organization({ name: 'Oak Hill District' });
    const otherState = await organization({
      name: 'Pine Flat District',
      domains: ['pine.example.org'],
      state: 'OK',
    });
    const loaded = await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('Ben', 'Stone', { organization: 'Oak Hill District', email: 'b@oak.example.org' }),
        person('Cy', 'Vale', { organization: 'Pine Flat District', email: 'c@pine.example.org' }),
        person('Di', 'West', {
          vertical: 'Higher Ed',
          organization: 'Cedar College',
          location: 'Cedar',
          email: 'd@cedar.example.edu',
        }),
      ]),
      { nameMatches: 'accept' },
    );
    expect(loaded.organizations).toMatchObject({
      created: 2,
      matchedByDomain: 1,
      matchedByName: 1,
      matchedUnderAnotherName: [
        {
          stateCode: 'TX',
          fileName: 'Maple Valley District',
          storedName: 'Maple Valley Public District',
        },
      ],
    });
    const employers = await database.query<{ first_name: string; id: string }>(
      `select p.first_name, emp.organization_id as id
       from people p join employment_assignments emp on emp.person_id = p.id order by 1`,
    );
    expect(employers.rows[0]?.id).toBe(byDomain);
    expect(employers.rows[1]?.id).toBe(byName);
    expect(employers.rows[2]?.id).not.toBe(otherState);

    const created = await database.query(
      `select org.organization_type_code, org.sector_code, org.government_level_code,
              org.needs_identity_review, org.email_domains, loc.city, loc.state_code::text
       from organizations org join organization_locations loc on loc.organization_id = org.id
       where org.name = 'Cedar College'`,
    );
    expect(created.rows).toEqual([
      {
        organization_type_code: 'college_university',
        sector_code: 'education',
        government_level_code: null,
        needs_identity_review: true,
        email_domains: ['cedar.example.edu'],
        city: 'Cedar',
        state_code: 'TX',
      },
    ]);
  });

  it('never chooses between two candidates', async () => {
    await organization({ name: 'East Shared', domains: ['shared.example.org'] });
    await organization({ name: 'West Shared', domains: ['shared.example.org'] });
    await organization({ name: 'Twin District' });
    await organization({ name: 'Twin District' });
    await organization({ name: 'Elm District', domains: ['elm.example.org'] });
    await organization({ name: 'Fir District', domains: ['fir.example.org'] });
    const before = await database.count('organizations');
    const loaded = await load(
      csv('a.csv', [
        person('A', 'One', { organization: 'North Shared', email: 'a@shared.example.org' }),
        person('B', 'Two', { organization: 'West Shared', email: 'b@shared.example.org' }),
        person('C', 'Three', { organization: 'Twin District', email: 'c@twin.example.org' }),
        person('D', 'Four', { organization: 'Elm District', email: 'd@fir.example.org' }),
        // Second row of an otherwise settled employer, on somebody else's domain.
        person('E', 'Five', { organization: 'Ash District', email: 'e1@ash.example.org' }),
        person('E', 'Six', { organization: 'Ash District', email: 'e2@ash.example.org' }),
        person('E', 'Seven', { organization: 'Ash District', email: 'e3@fir.example.org' }),
      ]),
    );
    expect(loaded.rejects.sort((a, b) => a.row - b.row)).toEqual([
      { row: 1, reason: 'organization_domain_matches_several' },
      { row: 3, reason: 'organization_name_matches_several' },
      { row: 4, reason: 'organization_domain_and_name_disagree' },
      { row: 7, reason: 'address_domain_belongs_to_another_organization' },
    ]);
    expect(await database.count('organizations')).toBe(before + 1);
  });

  it('keeps two new employers that share a mail domain apart, on every run', async () => {
    const file = csv('a.csv', [
      person('A', 'One', { organization: 'North Side', email: 'a@shared.example.org' }),
      person('B', 'Two', { organization: 'South Side', email: 'b@shared.example.org' }),
    ]);
    const first = await load(file);
    expect(first.organizations.created).toBe(2);
    const before = await everything();
    await load(file);
    expect(await everything()).toEqual(before);
  });
});

describe('domain verdicts', () => {
  const many = (count: number, over: (index: number) => Row): Row[] =>
    Array.from({ length: count }, (_value, index) =>
      person(`P${index}`, 'Reed', { email: `p${index}@maple.example.org`, ...over(index) }),
    );

  it('records a domain at the threshold, and leaves each address saying what it said', async () => {
    const loaded = await load(
      csv(
        'a.csv',
        many(50, (index) => ({ result: index < 5 ? 'ok' : index < 20 ? 'unknown' : 'catch_all' })),
      ),
    );
    expect(loaded.verdicts?.recorded).toEqual([
      { domain: 'maple.example.org', checked: 50, inconclusive: 45 },
    ]);
    const statuses = await database.query(
      `select validation_status as status, count(*)::int as n from email_addresses group by 1 order by 2`,
    );
    expect(statuses.rows).toEqual([
      { status: 'valid', n: 5 },
      { status: 'unknown', n: 15 },
      { status: 'accept_all', n: 30 },
    ]);
  });

  it.each([
    ['one address short', 49, 0],
    ['one result short of the share', 50, 6],
  ])('records nothing %s', async (_name, size, valid) => {
    const loaded = await load(
      csv(
        'a.csv',
        many(size, (index) => ({ result: index < valid ? 'ok' : 'unknown' })),
      ),
    );
    expect(loaded.verdicts?.recorded).toEqual([]);
  });

  it('withdraws its own verdict when newer results disagree, and never a person’s', async () => {
    await load(
      csv(
        'a.csv',
        many(50, () => ({ result: 'unknown' })),
      ),
    );
    const verdicts = new EmailDomainVerdictRepository(database, fixedClock(NOW));
    await verdicts.record({
      domain: 'other.example.org',
      reason: 'the office confirmed it',
      actor: 'operator',
    });
    const later = await load(
      csv(
        'b.csv',
        many(50, () => ({ result: 'ok' })),
      ),
      { artifactId: 'file-2', verifiedOn: '2026-12-20' },
    );
    expect(later.verdicts?.withdrawn).toHaveLength(1);
    expect((await verdicts.listActive()).map((verdict) => verdict.domain)).toEqual([
      'other.example.org',
    ]);
  });

  it('a person’s revocation outlives the next evaluation', async () => {
    await load(
      csv(
        'a.csv',
        many(50, () => ({ result: 'unknown' })),
      ),
    );
    const verdicts = new EmailDomainVerdictRepository(database, fixedClock(NOW));
    await verdicts.revoke({
      domain: 'maple.example.org',
      reason: 'too many bounces',
      actor: 'operator',
    });
    expect(await verdicts.evaluate({ actor: 'operator' })).toEqual({
      recorded: [],
      withdrawn: [],
      heldByOperator: ['maple.example.org'],
    });
    await expect(
      database.query(`update email_domain_verdicts set reason = 'x', revoked_at = null`),
    ).rejects.toThrow(/cannot be changed/);
    await expect(database.query('delete from email_domain_verdicts')).rejects.toThrow(
      /cannot be deleted/,
    );
  });
});

describe('contact reports', () => {
  const report = (name: string, lines: readonly string[]): string => {
    const path = join(directory, name);
    writeFileSync(path, `address,timestamp,kind\n${lines.join('\n')}\n`);
    return path;
  };
  const loadReport = (filePath: string) =>
    importContactReports(
      database,
      { filePath, reportedBy: 'sending-system', recordedBy: 'operator' },
      fixedClock(NOW),
    );

  it('keeps the latest contact per address and adds nothing the second time', async () => {
    const file = report('r.csv', [
      'Ada.Reed@maple.example.org,2026-12-10T09:00:00Z,contacted',
      'ada.reed@maple.example.org,2026-12-12T09:00:00-06:00,contacted',
      'nobody@unknown.example.org,2026-12-01,contacted',
    ]);
    const first = await loadReport(file);
    expect(first.recorded.contacted).toBe(3);
    const rollups = await database.query(
      `select address_normalized as address, contact_count, last_contacted_at
       from address_contact_rollups order by 1`,
    );
    expect(rollups.rows).toEqual([
      {
        address: 'ada.reed@maple.example.org',
        contact_count: 2,
        last_contacted_at: new Date('2026-12-12T15:00:00Z'),
      },
      {
        address: 'nobody@unknown.example.org',
        contact_count: 1,
        last_contacted_at: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    const before = await everything();
    expect(await loadReport(file)).toMatchObject({ alreadyKnown: 3, suppressionsAdded: 0 });
    expect(await everything()).toEqual(before);

    // An overlapping report adds only what is new, and an older date does not win.
    const overlap = await loadReport(
      report('r2.csv', [
        'ada.reed@maple.example.org,2026-12-10T09:00:00Z,contacted',
        'ada.reed@maple.example.org,2026-11-01T09:00:00Z,contacted',
      ]),
    );
    expect(overlap.recorded.contacted).toBe(1);
    const after = await database.query<{ contact_count: number; last_contacted_at: Date }>(
      `select contact_count, last_contacted_at from address_contact_rollups
       where address_normalized = 'ada.reed@maple.example.org'`,
    );
    expect(after.rows[0]).toEqual({
      contact_count: 3,
      last_contacted_at: new Date('2026-12-12T15:00:00Z'),
    });
    await expect(database.query('delete from contact_reports')).rejects.toThrow(/append-only/);
  });

  it('turns bounces, opt-outs and complaints into suppression with its own source', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone'), person('Cy', 'Vale')]));
    const path = join(directory, 'r.ndjson');
    writeFileSync(
      path,
      [
        {
          address: 'ada.reed@maple.example.org',
          timestamp: '2026-12-10T09:00:00Z',
          kind: 'bounced',
        },
        {
          address: 'ben.stone@maple.example.org',
          timestamp: '2026-12-10T09:00:00Z',
          kind: 'opted_out',
        },
        {
          address: 'ben.stone@maple.example.org',
          timestamp: '2026-12-11T09:00:00Z',
          kind: 'opted_out',
        },
        {
          address: 'cy.vale@maple.example.org',
          timestamp: '2026-12-10T09:00:00Z',
          kind: 'complained',
        },
        {
          address: 'who@unknown.example.org',
          timestamp: '2026-12-10T09:00:00Z',
          kind: 'complained',
        },
      ]
        .map((line) => JSON.stringify(line))
        .join('\n'),
    );
    const first = await loadReport(path);
    expect(first).toMatchObject({
      recorded: { contacted: 0, bounced: 1, opted_out: 2, complained: 2 },
      suppressionsAdded: 4,
      failedComplaints: 0,
      complaintsToReview: 1,
    });
    const entries = await database.query(
      `select scope, source, count(*)::int as n from suppression_entries group by 1, 2 order by scope::text, source::text`,
    );
    expect(entries.rows).toEqual([
      { scope: 'email', source: 'bounce', n: 1 },
      { scope: 'email', source: 'complaint', n: 2 },
      { scope: 'email', source: 'opt_out_request', n: 1 },
      { scope: 'person', source: 'complaint', n: 1 },
    ]);
    const before = await everything();
    await loadReport(path);
    expect(await everything()).toEqual(before);
  });

  it('reports rows it cannot read, and stop requests among them by name', async () => {
    const loaded = await loadReport(
      report('r.csv', [
        'not-an-address,2026-12-10T09:00:00Z,contacted',
        'a@maple.example.org,2026-12-10T09:00:00,contacted',
        'a@maple.example.org,soon,opted_out',
        'a@maple.example.org,2027-12-10T09:00:00Z,contacted',
        'a@maple.example.org,2026-02-30,contacted',
        'a@maple.example.org,2026-12-10T09:00:00Z,opened',
      ]),
    );
    expect(loaded.rejectedByReason).toEqual({
      address_not_usable: 1,
      timestamp_not_usable: 2,
      contacted_in_the_future: 1,
      kind_not_known_on_a_stop_request: 1,
    });
    expect(loaded).toMatchObject({ possibleStopsNotApplied: 1, stopsWithUnreadableTime: 1 });
  });
});

describe('the sendable export', () => {
  beforeEach(async () => {
    await new ExportPurposeRepository(database).approve({
      code: 'test_outreach',
      description: 'made up purpose for tests',
      owner: 'tests',
      approvedBy: 'tests',
    });
  });

  async function exported(
    over: Partial<Parameters<SendableExportRepository['stream']>[0]> = {},
    pageSize = 2,
  ) {
    let text = '';
    const result = await new SendableExportRepository(database, undefined, pageSize).stream(
      { stateCode: 'TX', purpose: 'test_outreach', requestedBy: 'operator', ...over },
      (chunk) => {
        text += chunk;
        return Promise.resolve();
      },
    );
    const [header = '', ...lines] = text.trimEnd().split('\r\n');
    return { result, header, lines, emails: lines.map((line) => line.split(',')[0] ?? '') };
  }
  const at = (local: string): string => `${local}@maple.example.org`;

  it('gives an address, a name, a place and a reason, and nothing that is not sendable', async () => {
    await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('Ben', 'Stone', { result: 'catch_all' }),
        person('Cy', 'Vale', { result: 'unknown' }),
        person('Di', 'West', { result: 'invalid' }),
        person('Main', 'Desk', { email: 'desk@maple.example.org', role: 'true' }),
        person('Flo', 'Ives', { state: 'OK', email: 'flo@plum.example.org', organization: 'Plum' }),
      ]),
    );
    const before = await exported();
    expect(before.header).toBe(
      'email,first_name,last_name,title,organization,unit,state,email_domain,verification_status,sendable_reason,last_contacted_at,source_page',
    );
    expect(before.lines).toEqual([
      'ada.reed@maple.example.org,Ada,Reed,Math Teacher,Maple Valley District,North Building,TX,maple.example.org,valid,address_verified,,https://maple.example.org/people/ada',
    ]);

    await new EmailDomainVerdictRepository(database).record({
      domain: 'maple.example.org',
      reason: 'mail server refuses checks',
      actor: 'operator',
    });
    const after = await exported();
    expect(after.emails.sort()).toEqual([at('ada.reed'), at('ben.stone'), at('cy.vale')]);
    expect(after.result.byReason).toEqual({ address_verified: 1, domain_blocks_verification: 2 });
    expect((await exported({ statuses: ['valid'] })).emails).toEqual([at('ada.reed')]);
    expect((await exported({ statuses: ['unknown'] })).emails).toEqual([at('cy.vale')]);
    expect((await exported({ stateCode: 'OK' })).emails).toEqual(['flo@plum.example.org']);
    for (const refused of ['invalid', 'risky', 'unvalidated', 'error'])
      await expect(exported({ statuses: ['valid', refused] })).rejects.toThrow(/never sendable/);
  });

  it('never exports a risky, unvalidated or failed check, even under a verdict', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    await new EmailDomainVerdictRepository(database).record({
      domain: 'maple.example.org',
      reason: 'mail server refuses checks',
      actor: 'operator',
    });
    for (const status of ['risky', 'unvalidated', 'error', 'invalid']) {
      await database.query('update email_addresses set validation_status = $1', [status]);
      expect((await exported()).lines, status).toEqual([]);
    }
  });

  it('puts never contacted first, then longest rested, across pages', async () => {
    const people = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
    await load(
      csv(
        'a.csv',
        people.map((first) => person(first, 'Reed')),
      ),
    );
    const path = join(directory, 'r.csv');
    writeFileSync(
      path,
      `address,timestamp,kind\n${[
        ['p4.reed', '2026-12-29T00:00:00Z'],
        ['p1.reed', '2026-10-01T00:00:00Z'],
        ['p5.reed', '2026-11-01T00:00:00.000001Z'],
        ['p2.reed', '2026-11-01T00:00:00.000002Z'],
      ]
        .map(([local, when]) => `${at(local ?? '')},${when},contacted`)
        .join('\n')}\n`,
    );
    await importContactReports(
      database,
      { filePath: path, reportedBy: 'sending-system', recordedBy: 'operator' },
      fixedClock(NOW),
    );
    for (const pageSize of [1, 2, 3, 100]) {
      const all = await exported({}, pageSize);
      expect(all.emails.slice(0, 3).sort(), `${pageSize}`).toEqual(
        ['p0.reed', 'p3.reed', 'p6.reed'].map(at),
      );
      expect(all.emails.slice(3)[0]).toBe(at('p1.reed'));
      expect(all.emails.slice(4, 6).sort()).toEqual([at('p2.reed'), at('p5.reed')]);
      expect(all.emails.at(-1)).toBe(at('p4.reed'));
      expect(all.result.neverContacted).toBe(3);
    }
    expect((await exported({ limit: 4 })).emails).toHaveLength(4);
    const rested = await new SendableExportRepository(database, fixedClock(NOW), 2).stream(
      {
        stateCode: 'TX',
        purpose: 'test_outreach',
        requestedBy: 'operator',
        minRestDays: 30,
      },
      () => Promise.resolve(),
    );
    expect(rested.rowCount).toBe(6);
  });

  it('records which addresses were in the file, and proves the suppression check', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    const { result, emails } = await exported();
    const recorded = await database.query<{ address: string }>(
      `select address_normalized as address from export_addresses
       where export_id = $1 order by position`,
      [result.exportId],
    );
    expect(recorded.rows.map((row) => row.address)).toEqual(emails);
    const row = await database.query<Record<string, unknown>>('select * from exports');
    expect(row.rows[0]).toMatchObject({
      status: 'completed',
      row_count: 2,
      purpose: 'test_outreach',
      checksum: result.checksum,
    });
    expect(row.rows[0]?.['suppression_checked_at']).not.toBeNull();
  });

  it('needs an approved purpose', async () => {
    await expect(exported({ purpose: 'made_up' })).rejects.toThrow(/not active and approved/);
    expect(await database.count('exports')).toBe(0);
  });

  it('honours every kind of suppression', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    const documentId = (
      await database.query<{ id: string }>('select source_document_id as id from supplied_files')
    ).rows[0]?.id as string;
    const organizationId = (await database.query<{ id: string }>('select id from organizations'))
      .rows[0]?.id as string;
    const personId = (
      await database.query<{ id: string }>(`select id from people where first_name = 'Ada'`)
    ).rows[0]?.id as string;
    const parentId = await organization({ name: 'Region' });
    await database.query(
      `insert into organization_relationships (
         parent_organization_id, child_organization_id, relationship_type_code,
         source_document_id, extraction_method_code
       ) select $1, $2, code, $3, 'file_import' from relationship_types
         where implies_subtree order by code limit 1`,
      [parentId, organizationId, documentId],
    );
    const area = async (type: string, name: string, parent: string | null): Promise<string> =>
      (
        await database.query<{ id: string }>(
          `insert into geographic_areas (area_type_code, name, name_normalized, parent_area_id, state_code)
           values ($1, $2, lower($2), $3, 'TX') returning id`,
          [type, name, parent],
        )
      ).rows[0]?.id as string;
    const stateArea = await area('state', 'Somewhere', null);
    const county = await area('county', 'Maple', stateArea);
    await database.query(
      'update organization_locations set geographic_area_id = $1 where organization_id = $2',
      [county, organizationId],
    );
    const jurisdictionId = (
      await database.query<{ id: string }>(
        `insert into jurisdictions (code, name, government_level_code)
         values ('t', 'T', 'special_district') returning id`,
      )
    ).rows[0]?.id as string;
    await database.query(
      `update organizations set jurisdiction_id = $1, government_level_code = 'special_district'
       where id = $2`,
      [jurisdictionId, organizationId],
    );

    const compliance = new ComplianceRepository(database);
    const base = { reason: 'asked', source: 'opt_out_request' as const, createdBy: 'operator' };
    const cases: [string, Parameters<ComplianceRepository['addSuppression']>[0], string[]][] = [
      ['email', { ...base, scope: 'email', value: at('ada.reed') }, [at('ben.stone')]],
      ['person', { ...base, scope: 'person', value: personId, personId }, [at('ben.stone')]],
      ['domain', { ...base, scope: 'domain', value: 'maple.example.org' }, []],
      ['parent domain', { ...base, scope: 'domain', value: 'example.org' }, []],
      [
        'organization',
        { ...base, scope: 'organization', value: organizationId, organizationId },
        [],
      ],
      [
        'subtree',
        {
          ...base,
          scope: 'organization_subtree',
          value: parentId,
          organizationId: parentId,
        },
        [],
      ],
      [
        'county',
        { ...base, scope: 'geographic_area', value: county, geographicAreaId: county },
        [],
      ],
      [
        'state',
        { ...base, scope: 'geographic_area', value: stateArea, geographicAreaId: stateArea },
        [],
      ],
      ['jurisdiction', { ...base, scope: 'jurisdiction', value: 't', jurisdictionId }, []],
      [
        'level',
        {
          ...base,
          scope: 'government_level',
          value: 'special_district',
          governmentLevelCode: 'special_district',
        },
        [],
      ],
      ['source', { ...base, scope: 'source', value: documentId, sourceDocumentId: documentId }, []],
      [
        'purpose',
        {
          ...base,
          scope: 'export_purpose',
          value: 'test_outreach',
          exportPurpose: 'test_outreach',
        },
        [],
      ],
      ['global', { ...base, scope: 'global', value: '*' }, []],
    ];
    expect((await exported()).emails.sort()).toEqual([at('ada.reed'), at('ben.stone')]);
    for (const [name, entry, left] of cases) {
      const id = await compliance.addSuppression(entry);
      expect((await exported()).emails, name).toEqual(left);
      await compliance.revokeSuppression(id, 'test', 'operator');
    }
    expect((await exported()).emails).toHaveLength(2);
  });

  it('catches an opt-out recorded after the page was read', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    const compliance = new ComplianceRepository(database);
    let armed = true;
    const interrupted = {
      query: async <T>(text: string, params?: readonly unknown[]) => {
        const result = await database.query<T>(text, params);
        if (armed && text.includes('candidate as materialized')) {
          armed = false;
          await compliance.addSuppression({
            scope: 'email',
            value: at('ada.reed'),
            reason: 'asked just now',
            source: 'opt_out_request',
            createdBy: 'operator',
          });
        }
        return result;
      },
    };
    let text = '';
    const result = await new SendableExportRepository(interrupted).stream(
      { stateCode: 'TX', purpose: 'test_outreach', requestedBy: 'operator' },
      (chunk) => {
        text += chunk;
        return Promise.resolve();
      },
    );
    expect(result).toMatchObject({ rowCount: 1, suppressedCount: 1 });
    expect(text).not.toContain('ada.reed');
  });

  it('leaves out a mailbox that an opted out person or an office also uses', async () => {
    await load(
      csv('a.csv', [
        person('Ada', 'Reed'),
        person('Ben', 'Stone', { organization: 'Other Place', email: 'ben@other.example.org' }),
        person('Cy', 'Vale'),
      ]),
    );
    // The same two mailboxes, seen again at the other employer.
    await database.query(
      `insert into email_addresses (
         person_id, organization_id, address, address_normalized, domain, local_part,
         classification, source_document_id, extraction_method_code
       )
       select case when ea.local_part = 'ada.reed' then ben.id end, other.organization_id,
              ea.address, ea.address_normalized, ea.domain, ea.local_part,
              (case when ea.local_part = 'ada.reed' then 'published' else 'general_inbox' end)::email_classification,
              ea.source_document_id, 'file_import'
       from email_addresses ea
       cross join (select id from people where first_name = 'Ben') ben
       cross join (select organization_id from email_addresses where local_part = 'ben') other
       where ea.local_part in ('ada.reed', 'cy.vale')`,
    );
    const ben = (
      await database.query<{ id: string }>(`select id from people where first_name = 'Ben'`)
    ).rows[0]?.id as string;
    expect((await exported()).emails.sort()).toEqual([at('ada.reed'), 'ben@other.example.org']);
    await new ComplianceRepository(database).addSuppression({
      scope: 'person',
      value: ben,
      personId: ben,
      reason: 'asked',
      source: 'complaint',
      createdBy: 'operator',
    });
    expect((await exported()).emails).toEqual([]);
  });

  it('leaves out an employer with locations in two states rather than guessing', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    await database.query(
      `insert into organization_locations (
         organization_id, state_code, source_document_id, extraction_method_code
       ) select organization_id, 'OK', source_document_id, 'file_import' from organization_locations`,
    );
    expect((await exported()).emails).toEqual([]);
    expect((await exported({ stateCode: 'OK' })).emails).toEqual([]);
  });

  it('marks the export failed when the file cannot be written', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    await expect(
      new SendableExportRepository(database).stream(
        { stateCode: 'TX', purpose: 'test_outreach', requestedBy: 'operator' },
        () => Promise.reject(new Error('disk full')),
      ),
    ).rejects.toThrow('disk full');
    expect(await database.count('exports', `status = 'failed'`)).toBe(1);
  });
});

describe('the contacts command', () => {
  async function run(...args: string[]): Promise<{ code: number; out: Record<string, unknown> }> {
    const lines: string[] = [];
    const code = await runContactsCommand(args, {
      client: database,
      settings,
      seedReference: () => Promise.resolve({}),
      print: (line) => lines.push(line),
      clock: fixedClock(NOW),
    });
    return { code, out: JSON.parse(lines.join('\n')) as Record<string, unknown> };
  }

  it('loads a file only with --apply and writes the rows it set aside', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed'),
      person('Ben', 'Stone', { email: 'ben@mail.example.net', free: 'true' }),
    ]);
    const args = [
      'import',
      file,
      '--artifact-id',
      'a',
      '--verified-on',
      '2026-12-01',
      '--by',
      'op',
    ];
    const dry = await run(...args);
    expect(dry.out).toMatchObject({ mode: 'dry_run', next: expect.stringContaining('--apply') });
    expect(await database.count('people')).toBe(0);
    const applied = await run(...args, '--apply');
    expect(applied.out).toMatchObject({ mode: 'applied', quarantined: 1 });
    const aside = readFileSync(applied.out['quarantineFile'] as string, 'utf8');
    expect(aside).toBe('{"row":2,"reason":"personal_mail_domain"}\n');

    await expect(run('import', file, '--artifact-id', 'a', '--by', 'op')).rejects.toThrow(
      '--verified-on is required',
    );
  });

  it('suppresses one address or one domain and refuses anything unclear', async () => {
    await run('suppress', '--email', 'Ada@Maple.example.org', '--reason', 'asked', '--by', 'op');
    await run('suppress', '--domain', '@maple.example.org', '--reason', 'asked', '--by', 'op');
    const entries = await database.query(
      'select scope, value, source from suppression_entries order by scope',
    );
    expect(entries.rows).toEqual([
      { scope: 'email', value: 'ada@maple.example.org', source: 'manual_review' },
      { scope: 'domain', value: 'maple.example.org', source: 'manual_review' },
    ]);
    await expect(run('suppress', '--reason', 'x', '--by', 'op')).rejects.toThrow(/either/);
    await expect(
      run('suppress', '--domain', 'nonsense', '--reason', 'x', '--by', 'op'),
    ).rejects.toThrow(/not a usable domain/);
  });

  it('records, lists and revokes a verdict', async () => {
    const on = ['--domain', 'maple.example.org', '--by', 'op'];
    await run('verdicts', 'record', ...on, '--reason', 'server refuses');
    await expect(run('verdicts', 'record', ...on, '--reason', 'again')).rejects.toThrow(
      /already has/,
    );
    expect((await run('verdicts', 'list')).out).toMatchObject([{ domain: 'maple.example.org' }]);
    await run('verdicts', 'revoke', ...on, '--reason', 'it answers now');
    expect((await run('verdicts', 'list')).out).toEqual([]);
    await expect(run('verdicts', 'revoke', ...on)).rejects.toThrow('--reason is required');
  });

  it('exports to a new file and leaves nothing behind when it is refused', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const output = join(directory, 'out.csv');
    const args = [
      'export',
      '--state',
      'tx',
      '--purpose',
      'test_use',
      '--output',
      output,
      '--by',
      'op',
    ];
    await expect(run(...args)).rejects.toThrow(/not active and approved/);
    expect(readdirSync(directory).filter((name) => name.startsWith('out'))).toEqual([]);
    await new ExportPurposeRepository(database).approve({
      code: 'test_use',
      description: 'made up purpose for tests',
      owner: 'tests',
      approvedBy: 'tests',
    });
    expect((await run(...args)).out).toMatchObject({ rowCount: 1, output });
    expect(readFileSync(output, 'utf8').split('\r\n')).toHaveLength(3);
    await expect(run(...args)).rejects.toThrow(/already exists/);
  });
});

describe('what has to hold when files disagree, arrive late or go wrong', () => {
  const at = (local: string): string => `${local}@maple.example.org`;
  const later = { artifactId: 'file-2', verifiedOn: '2026-12-20' };

  beforeEach(async () => {
    await new ExportPurposeRepository(database).approve({
      code: 'test_outreach',
      description: 'made up purpose for tests',
      owner: 'tests',
      approvedBy: 'tests',
    });
  });

  async function exported(stateCode = 'TX'): Promise<string[][]> {
    let text = '';
    await new SendableExportRepository(database, undefined, 2).stream(
      { stateCode, purpose: 'test_outreach', requestedBy: 'operator' },
      (chunk) => {
        text += chunk;
        return Promise.resolve();
      },
    );
    return text
      .trimEnd()
      .split('\r\n')
      .slice(1)
      .map((line) => line.split(','));
  }
  const emails = async (): Promise<(string | undefined)[]> =>
    (await exported()).map((row) => row[0]).sort();

  const report = (...lines: string[]): string => {
    const path = join(directory, `report-${lines.length}-${Math.random()}.csv`);
    writeFileSync(path, `address,timestamp,kind\n${lines.join('\n')}\n`);
    return path;
  };
  const loadReport = (filePath: string, client: SqlClient = database) =>
    importContactReports(
      client,
      { filePath, reportedBy: 'sending-system', recordedBy: 'operator' },
      fixedClock(NOW),
    );
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await runContactsCommand(args, {
      client: database,
      settings,
      seedReference: () => Promise.resolve({}),
      print: (line) => lines.push(line),
      clock: fixedClock(NOW),
    });
    return { code, out: JSON.parse(lines.join('\n')) as Record<string, unknown> };
  };

  /** Somebody a crawl collected, with a key built from the name. */
  async function collected(
    addresses: string[],
    over: Partial<Parameters<IngestionRepository['ingestPerson']>[0]> = {},
  ): Promise<string> {
    const organizationId = (
      await database.query<{ id: string }>(
        `select id from organizations where name = 'Maple Valley District'`,
      )
    ).rows[0]?.id as string;
    const person = await new IngestionRepository(database).ingestPerson({
      organizationId,
      organizationalUnitId: null,
      dutyLocationId: null,
      fullNamePublished: 'Ada Reed',
      nameParts: {
        prefix: null,
        firstName: 'Ada',
        middleName: null,
        lastName: 'Reed',
        suffix: null,
      },
      identityKey: `${organizationId}|reed-ada`,
      recordKey: 'record-1',
      titlePublished: 'Aide',
      titleNormalized: 'Aide',
      roleCategoryCode: 'other',
      jobFamilyCode: 'unknown',
      seniorityCode: 'unknown',
      specialty: null,
      normalizationMethod: 'rule_table',
      normalizationRuleSource: null,
      taxonomyVersion: '1',
      normalizationConfidence: 0.5,
      departmentPublished: null,
      sourceDocumentId: await sourceDocument(),
      crawlRunId: null,
      extractionMethod: 'file_import',
      confidence: 0.9,
      observedAt: '2026-06-01T00:00:00.000Z',
      emails: addresses.map((address) => ({
        address,
        addressNormalized: address,
        domain: address.split('@')[1] ?? '',
        localPart: address.split('@')[0] ?? '',
        classification: 'published' as const,
        obfuscation: 'none' as const,
        sourceValue: address,
      })),
      ...over,
    });
    return person.personId;
  }

  it.each([
    ['another employer', { organization: 'Beta' }],
    ['an employer in another state', { organization: 'Beta', state: 'OK' }],
  ])('keeps an address out once its newest result, at %s, is invalid', async (_name, over) => {
    const shared = (local: string): string => `${local}@shared.example.org`;
    await load(
      csv('a.csv', [
        person('Ada', 'Reed', { organization: 'Alpha', email: shared('ada') }),
        person('Bo', 'Lee', { email: shared('bo'), ...over }),
      ]),
    );
    await load(
      csv('b.csv', [
        person('Ada', 'Reed', { email: shared('ada'), result: 'invalid', ...over }),
        person('Cy', 'Fox', { organization: 'Alpha', email: shared('cy') }),
      ]),
      later,
    );
    const all = [...(await exported()), ...(await exported('OK'))].map((row) => row[0]);
    expect(all.sort()).toEqual([shared('bo'), shared('cy')]);
  });

  it('honours every stop with a readable address, and fails the run for any it cannot apply', async () => {
    const people = ['Ada', 'Ben', 'Cy', 'Di', 'Eve'].map((first) => person(first, 'Reed'));
    await load(csv('a.csv', people));
    const readable = report(
      `${at('ada.reed')},2026-12-10 09:00:00,opted_out`,
      `${at('ben.reed')},12/10/2026,complained`,
      `"Reed, Di <${at('di.reed')}>",2026-12-10,opted_out`,
    );
    const command = (path: string) =>
      run('report', path, '--reported-by', 'sending-system', '--by', 'op');
    const first = await command(readable);
    expect(first.code).toBe(0);
    expect(first.out).toMatchObject({
      suppressionsAdded: 3,
      stopsWithUnreadableTime: 2,
      possibleStopsNotApplied: 0,
    });
    expect(await emails()).toEqual([at('cy.reed'), at('eve.reed')]);
    const noted = await database.query(
      `select s.reason, r.occurred_at = f.recorded_at as dated_when_loaded
       from suppression_entries s
       join contact_reports r on r.address_normalized = s.value
       join supplied_files f on f.source_document_id = r.source_document_id
       where s.value = $1`,
      [at('ada.reed')],
    );
    expect(noted.rows).toEqual([
      { reason: expect.stringContaining('could not be read'), dated_when_loaded: true },
    ]);
    const before = await everything();
    await command(readable);
    expect(await everything()).toEqual(before);

    const unclear = await command(
      report(
        `${at('cy.reed')},2026-12-10,unsubscribed`,
        'not an address,2026-12-10,opted_out',
        `${at('eve.reed')},2026-12-10,`,
      ),
    );
    expect(unclear.code).toBe(1);
    expect(unclear.out).toMatchObject({
      possibleStopsNotApplied: 3,
      rejectedByReason: {
        kind_not_known_on_a_stop_request: 2,
        address_not_usable_on_a_stop_request: 1,
      },
    });
    expect(
      await database.count('supplied_files', `kind = 'contact_report' and completed_at is null`),
    ).toBe(1);
  });

  const q = '"';
  it.each([
    ['old Mac line endings', (a: string) => `address,timestamp,kind\r${a},2026-12-10,opted_out\r`],
    [
      'a carriage return alone inside a file of line feeds',
      (a: string) =>
        `address,timestamp,kind,note\nx@z.example.org,2026-12-10,contacted,called\r${a},2026-12-10,opted_out,\n`,
    ],
    [
      'the address twice, as a name and in brackets',
      (a: string) => `address,timestamp,kind\n'${a}' <${a}>,2026-12-10,opted_out\n`,
    ],
  ])('applies a stop in a report with %s', async (_name, content) => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const path = join(directory, 'stop.csv');
    writeFileSync(path, content(at('ada.reed')));
    const { code, out } = await run('report', path, '--reported-by', 'sender', '--by', 'op');
    expect(code).toBe(0);
    expect(out).toMatchObject({ rejected: 0, suppressionsAdded: 1 });
    expect(await emails()).toEqual([]);
  });

  it.each([
    [
      'a note whose quotation mark closes rows later',
      'line_break_in_a_value',
      (a: string) =>
        `address,timestamp,kind,note\nx@z.example.org,2026-12-10,contacted,${q}left message\n${a},2026-12-10,opted_out,\ny@z.example.org,2026-12-10,contacted,${q}ok${q}\n`,
    ],
    [
      'an unquoted comma that shifts the values',
      'more_values_than_columns',
      (a: string) => `address,note,kind,timestamp\n${a},stop, contacted,opted_out,2026-12-10\n`,
    ],
    [
      'a leading apostrophe',
      'address_not_clear',
      (a: string) => `address,timestamp,kind\n'${a},2026-12-10,opted_out\n`,
    ],
    [
      'a leading equals sign',
      'address_not_clear',
      (a: string) => `address,timestamp,kind\n=${a},2026-12-10,opted_out\n`,
    ],
    [
      'a return address that wraps the real one',
      'address_not_clear',
      (a: string) =>
        `address,timestamp,kind\nbounce+${a.replace('@', '=')}@relay.example.org,2026-12-10,bounced\n`,
    ],
    [
      'two addresses in one field',
      'address_not_usable',
      (a: string) =>
        `address,timestamp,kind\nAda <${a}> via <list@relay.example.org>,2026-12-10,opted_out\n`,
    ],
  ])('fails a report with %s and never marks it complete', async (_name, reason, content) => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const path = join(directory, 'stop.csv');
    writeFileSync(path, content(at('ada.reed')));
    const { code, out } = await run('report', path, '--reported-by', 'sender', '--by', 'op');
    expect(code).toBe(1);
    expect(out).toMatchObject({
      possibleStopsNotApplied: 1,
      // A form nobody holds is suppressed as written, and still fails the run.
      suppressionsAdded: reason === 'address_not_clear' ? 1 : 0,
      rejectedByReason: { [`${reason}_on_a_stop_request`]: 1 },
    });
    expect(
      await database.count('supplied_files', `kind = 'contact_report' and completed_at is null`),
    ).toBe(1);
  });

  it.each(['cy~v', 'cy=v', 'cy/v', 'cy#1', '-cy', "'cy"])(
    'applies a stop for the unusual address %s@ when somebody here holds exactly that',
    async (local) => {
      await load(csv('a.csv', [person('Cy', 'Vale', { email: at(local) })]));
      expect(await emails()).toEqual([at(local)]);
      const path = report(`${at(local)},2026-12-10,opted_out`);
      const { code, out } = await run('report', path, '--reported-by', 'sender', '--by', 'op');
      expect(code).toBe(0);
      expect(out).toMatchObject({ rejected: 0, stopsForAddressesNotHeld: 0, suppressionsAdded: 1 });
      expect(await emails()).toEqual([]);
    },
  );

  it('reads a dot after the domain as the same address, and suppresses an accented one as written', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const command = (line: string) =>
      run('report', report(line), '--reported-by', 'sender', '--by', 'op');
    expect((await command(`${at('ada.reed')}.,2026-12-10,opted_out`)).code).toBe(0);
    expect(await emails()).toEqual([]);
    const accented = await command(`${at('josé')},2026-12-10,complained`);
    expect(accented.code).toBe(1);
    expect(accented.out).toMatchObject({
      suppressionsAdded: 1,
      rejectedByReason: { address_not_clear_on_a_stop_request: 1 },
    });
    const entries = await database.query(
      `select distinct value from suppression_entries where scope = 'email' order by 1`,
    );
    expect(entries.rows).toEqual([{ value: at('ada.reed') }, { value: at('josé') }]);
  });

  it('counts stops for addresses nobody here holds', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const { code, out } = await run(
      'report',
      report(
        `${at('ada.reed')},2026-12-10,bounced`,
        `${at('20ada.reed')},2026-12-10,opted_out`,
        'bounces-ada.reed-maple.example.org@relay.example.org,2026-12-10,bounced',
      ),
      '--reported-by',
      'sender',
      '--by',
      'op',
    );
    expect(code).toBe(0);
    expect(out).toMatchObject({ stopsForAddressesNotHeld: 2, suppressionsAdded: 3 });
  });

  it('fails a report with a contact it cannot use, and records the rest', async () => {
    const path = report(
      `${at('ada.reed')},2026-12-30 09:00:00,contacted`,
      `${at('ben.stone')},2026-12-30 09:00:00Z,contacted`,
    );
    for (const recorded of [1, 0]) {
      const { code, out } = await run('report', path, '--reported-by', 'sender', '--by', 'op');
      expect(code).toBe(1);
      expect(out).toMatchObject({
        recorded: { contacted: recorded },
        possibleStopsNotApplied: 0,
        rejectedByReason: { timestamp_not_usable: 1 },
      });
    }
  });

  it('lets a corrected report use the id of one refused for its header', async () => {
    const path = join(directory, 'r.csv');
    const args = ['report', path, '--reported-by', 'sender', '--by', 'op', '--artifact-id', 'day1'];
    const row = `${at('ada.reed')},2026-12-10,opted_out\n`;
    writeFileSync(path, `Address,Timestamp,Kind\n${row}`);
    await expect(run(...args)).rejects.toThrow(/has no address/);
    writeFileSync(path, `address,timestamp,kind\n${row}`);
    expect((await run(...args)).code).toBe(0);
  });

  it('applies a stop it can read in a row that may hide another one, and still fails', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const path = join(directory, 'stop.csv');
    writeFileSync(
      path,
      `address,timestamp,kind,note\n${at('ada.reed')},2026-12-10,opted_out,${q}line one\nline two${q}\n`,
    );
    const { code, out } = await run('report', path, '--reported-by', 'sender', '--by', 'op');
    expect(code).toBe(1);
    expect(out).toMatchObject({ possibleStopsNotApplied: 1, suppressionsAdded: 1 });
    expect(await emails()).toEqual([]);
  });

  it.each([
    ['one row and no header', 'r.csv', 'a@z.example.org,2026-12-10,opted_out\n', /has no address/],
    ['a header and no rows', 'r.csv', 'address,timestamp,kind\n', /has no rows/],
    ['nothing in it', 'r.csv', '', /has no rows/],
    ['nothing in it, as NDJSON', 'r.ndjson', '\n', /has no rows/],
    [
      'two kind columns',
      'r.csv',
      'address,timestamp,kind,kind\na@z.example.org,2026-12-10,opted_out,contacted\n',
      /more than one kind/,
    ],
  ])('refuses a report with %s', async (_name, file, content, message) => {
    const path = join(directory, file);
    writeFileSync(path, content);
    await expect(run('report', path, '--reported-by', 'sender', '--by', 'op')).rejects.toThrow(
      message,
    );
    expect(await database.count('supplied_files', 'completed_at is not null')).toBe(0);
  });

  it('loads a contact file with old Mac line endings and refuses one it reads as empty', async () => {
    const file = csv('a.csv', [person('Ada', 'Reed')]);
    const text = readFileSync(file, 'utf8');
    const [header = '', row = ''] = text.split('\r\n');
    writeFileSync(file, text.replaceAll('\r\n', '\r'));
    expect((await load(file)).people.created).toBe(1);
    writeFileSync(file, row);
    await expect(load(file, later)).rejects.toThrow(/has no state/);
    writeFileSync(file, header);
    await expect(load(file, later)).rejects.toThrow(/has no rows/);
  });

  it('sets aside a contact row whose stray quotation mark took in the rows after it', async () => {
    const quoted = (row: Row): string =>
      CONTACT_FILE_COLUMNS.map((column) => row[column] ?? '').join(',');
    const path = join(directory, 'a.csv');
    writeFileSync(
      path,
      [
        CONTACT_FILE_COLUMNS.join(','),
        quoted(person('Ada', 'Reed', { title: `${q}Math Teacher` })),
        quoted(person('Ben', 'Stone')),
        quoted(person('Cy', 'Vale', { title: `${q}Aide${q}` })),
        quoted(person('Di', 'West', { title: `${q}Head of\nScience${q}` })),
      ].join('\n'),
    );
    for (const apply of [[], ['--apply']]) {
      const { code, out } = await run(
        ...['import', path, '--artifact-id', 'a', '--verified-on', '2026-12-01', '--by', 'op'],
        ...apply,
      );
      expect(code).toBe(1);
      expect(out).toMatchObject({
        rows: 2,
        quarantinedByReason: { row_holds_other_rows: 1 },
        rowsPossiblyMissing: 2,
        people: { created: 1 },
      });
    }
    expect(await database.count('supplied_files', 'completed_at is null')).toBe(1);
  });

  it('loads a title that runs over two lines as an ordinary row', async () => {
    const file = csv('a.csv', [person('Di', 'West', { title: 'Head of\r\nScience, Art' })]);
    const { code, out } = await run(
      ...['import', file, '--artifact-id', 'a', '--verified-on', '2026-12-01', '--by', 'op'],
      '--apply',
    );
    expect(code).toBe(0);
    expect(out).toMatchObject({ quarantined: 0, rowsPossiblyMissing: 0 });
    expect(await database.count('supplied_files', 'completed_at is not null')).toBe(1);
  });

  it('loads the same people from a file that leaves off empty values at the end of a row', async () => {
    const file = csv('full.csv', [
      person('Ada', 'Reed'),
      person('Ben', 'Stone'),
      person('Cy', 'Vale', { email: '' }),
      person('Di', 'West', { source_url: '' }),
      person('Eve', 'Hart', { name_source: 'derived-from-email(pattern)' }),
      person('Flo', 'Ives'),
    ]);
    const trimmed = join(directory, 'trimmed.csv');
    writeFileSync(trimmed, readFileSync(file, 'utf8').replace(/,+(?=\r\n)/g, ''));
    expect(readFileSync(trimmed, 'utf8')).not.toEqual(readFileSync(file, 'utf8'));
    const { sha256: _full, ...full } = await load(file, { apply: false });
    const { sha256: _trimmed, ...dry } = await load(trimmed, { apply: false });
    expect(dry).toEqual(full);
    const loaded = await load(trimmed);
    expect(loaded.people.created).toBe(3);
    expect(loaded.skippedWithoutEmail).toBe(1);
    expect(await emails()).toEqual([at('ada.reed'), at('ben.stone'), at('flo.ives')]);
  });

  it('never stores a worked out name as published when the row is cut before its last value', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { name_source: 'derived-from-email(pattern)' }),
      person('Ben', 'Stone'),
    ]);
    writeFileSync(file, readFileSync(file, 'utf8').replace(',derived', '\r,derived'));
    expect((await load(file)).rejects).toEqual([
      { row: 1, reason: 'fewer_values_than_columns' },
      { row: 2, reason: 'fewer_values_than_columns' },
    ]);
    expect(await emails()).toEqual([at('ben.stone')]);
  });

  it('takes a line break beside an address or a page as untidy, not as hidden rows', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { email: `${at('ada.reed')}\n` }),
      person('Ben', 'Stone', { source_url: '\r\nhttps://maple.example.org/people/ben' }),
    ]);
    const loaded = await load(file);
    expect(loaded).toMatchObject({ quarantined: 0, rowsPossiblyMissing: 0 });
    expect(await emails()).toEqual([at('ada.reed'), at('ben.stone')]);
  });

  it('still asks about an employer when the stored one is only named by a repeated address', async () => {
    const on = (local: string): string => `${local}@shared.example.org`;
    await load(csv('a.csv', [person('Cy', 'Fox', { organization: 'Alpha', email: on('cy') })]));
    const loaded = await load(
      csv('b.csv', [
        person('Bo', 'Lee', { organization: 'Beta', email: on('bo') }),
        person('Flo', 'Ives', { organization: 'Beta', email: on('flo') }),
        person('Flo', 'Ives', { organization: 'Alpha', email: on('flo') }),
      ]),
      later,
    );
    expect(loaded.quarantinedByReason).toEqual({ organization_matched_under_another_name: 2 });
    expect((await exported()).map((row) => [row[0], row[4]]).sort()).toEqual([
      [on('cy'), 'Alpha'],
      [on('flo'), 'Alpha'],
    ]);
  });

  it('sets aside both halves of a contact row cut in two, and a row with a value too many', async () => {
    const file = csv('a.csv', [
      person('Ada', 'Reed', { title: 'MathXTeacher' }),
      person('Ben', 'Stone', { title: 'MathYTeacher', name_source: 'name-split' }),
      person('Cy', 'Vale'),
    ]);
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace('MathXT', 'Math\rT').replace('MathYT', 'Math,T'));
    const loaded = await load(file);
    expect(loaded.rejects).toEqual([
      { row: 1, reason: 'fewer_values_than_columns' },
      { row: 2, reason: 'fewer_values_than_columns' },
      { row: 3, reason: 'more_values_than_columns' },
    ]);
    expect(loaded).toMatchObject({ skippedWithoutEmail: 0, rowsPossiblyMissing: 0 });
  });

  it.each([
    ['its source page is prohibited', { source_url: 'https://closed.example.org/x' }],
    ['it is marked as personal mail', { free: 'true' }],
    ['its kind of employer is not known', { vertical: 'Parks' }],
    ['it has no source page', { source_url: '' }],
    ['a flag cannot be read', { free: '??' }],
    ['it names somebody else', { first_name: 'Zoe', last_name: 'Quill', name: 'Zoe Quill' }],
  ])('never makes an address sendable from a row set aside because %s', async (_name, over) => {
    await database.query(
      `insert into source_policies (domain, collection_status, commercial_use_status, review_notes)
       values ('closed.example.org', 'prohibited', 'unknown', 'asked us not to')`,
    );
    const load1 = (name: string, result: string, verifiedOn: string, extra: Row = {}) =>
      load(csv(`${name}.csv`, [person('Ada', 'Reed', { result, ...extra })]), {
        artifactId: name,
        verifiedOn,
      });
    await load1('bad', 'invalid', '2026-02-01');
    const good = await load1('good', 'ok', '2026-12-01', over);
    expect(good).toMatchObject({ quarantined: 1, validationResultsAdded: 0 });
    expect(await emails()).toEqual([]);

    await load1('stored', 'ok', '2026-12-05');
    expect(await emails()).toEqual([at('ada.reed')]);
    await load1('worse', 'invalid', '2026-12-20', over);
    expect(await emails()).toEqual([]);
  });

  it('a middling result from a row set aside gives way to a worse one that arrives late', async () => {
    const one = (name: string, result: string, verifiedOn: string, over: Row = {}) =>
      load(csv(`${name}.csv`, [person('Ada', 'Reed', { result, ...over })]), {
        artifactId: name,
        verifiedOn,
      });
    await one('a', 'ok', '2026-01-01');
    await one('b', 'unknown', '2026-03-01', { source_url: '' });
    await one('c', 'invalid', '2026-02-01');
    const held = await database.query('select validation_status from email_addresses');
    expect(held.rows).toEqual([{ validation_status: 'invalid' }]);
  });

  it.each(['aside', 'invalid'])(
    'a row set aside never hides a bad result at another employer, with the %s file loaded first',
    async (firstFile) => {
      const email = 'ada@shared.example.org';
      await load(
        csv('a.csv', [
          person('Ada', 'Reed', { organization: 'Alpha', email }),
          person('Bo', 'Lee', { organization: 'Beta', email: 'bo@shared.example.org' }),
        ]),
        { verifiedOn: '2026-01-01' },
      );
      const aside = () =>
        load(
          csv('b.csv', [
            person('Zoe', 'Quill', { organization: 'Alpha', email, result: 'unknown' }),
          ]),
          { artifactId: 'aside', verifiedOn: '2026-12-01' },
        );
      const invalid = () =>
        load(
          csv('c.csv', [person('Ada', 'Reed', { organization: 'Beta', email, result: 'invalid' })]),
          {
            artifactId: 'invalid',
            verifiedOn: '2026-06-01',
          },
        );
      for (const next of firstFile === 'aside' ? [aside, invalid] : [invalid, aside]) await next();
      await new EmailDomainVerdictRepository(database, fixedClock(NOW)).record({
        domain: 'shared.example.org',
        reason: 'server refuses',
        actor: 'operator',
      });
      expect(await emails()).toEqual(['bo@shared.example.org']);
    },
  );

  it('rows set aside never create a domain verdict, and count once they are stored', async () => {
    const people = (count: number, prefix: string, over: Row): Row[] =>
      Array.from({ length: count }, (_value, index) => person(`${prefix}${index}`, 'Reed', over));
    await load(csv('a.csv', [...people(55, 'P', {}), ...people(5, 'U', { result: 'unknown' })]));
    const renamed = csv(
      'b.csv',
      people(55, 'P', { result: 'unknown', organization: 'Maple Valley ISD' }),
    );
    const waiting = await load(renamed, later);
    expect(waiting).toMatchObject({ quarantined: 55, loweredByRowsSetAside: 55 });
    expect(waiting.verdicts?.recorded).toEqual([]);
    expect(await emails()).toEqual([]);

    const accepted = await load(renamed, { ...later, nameMatches: 'accept' });
    expect(accepted.verdicts?.recorded).toEqual([
      { domain: 'maple.example.org', checked: 60, inconclusive: 60 },
    ]);
  });

  it('a stored row that another row in its file contradicts does not feed a verdict either', async () => {
    const twice = Array.from({ length: 55 }, (_value, index) => [
      person(`P${index}`, 'Reed'),
      person(`P${index}`, 'Reed', { result: 'unknown' }),
    ]).flat();
    const loaded = await load(csv('a.csv', twice));
    expect(loaded.verdicts?.recorded).toEqual([]);
    expect(await emails()).toEqual([]);
  });

  it('counts the addresses that rows set aside took off the lists, in a dry run too', async () => {
    const people = (over: Row): Row[] =>
      ['Ada', 'Ben', 'Cy'].map((first) => person(first, 'Reed', over));
    await load(csv('a.csv', [...people({}), person('Di', 'Reed', { result: 'invalid' })]));
    const bad = csv('b.csv', [
      ...people({ vertical: 'Parks', result: 'invalid' }),
      person('Di', 'Reed', { vertical: 'Parks', result: 'invalid' }),
    ]);
    for (const apply of [false, true])
      expect(await load(bad, { ...later, apply })).toMatchObject({
        quarantined: 4,
        loweredByRowsSetAside: 3,
      });
    expect(await emails()).toEqual([]);
    const old = csv('c.csv', people({ vertical: 'Parks', result: 'invalid', unit: 'Old' }));
    const good = csv('d.csv', people({}));
    await load(good, { artifactId: 'same-day', verifiedOn: later.verifiedOn });
    expect(await emails()).toEqual([]);
    await load(good, { artifactId: 'next-day', verifiedOn: '2026-12-21' });
    expect(await emails()).toHaveLength(3);
    const late = await load(old, { artifactId: 'old', verifiedOn: '2026-12-05' });
    expect(late.loweredByRowsSetAside).toBe(0);
    expect(await emails()).toHaveLength(3);
  });

  it('takes no title from a row whose worked out name is somebody else', async () => {
    const email = at('jsmith');
    const over = { email, title: 'Superintendent', name_source: 'derived-from-email(pattern)' };
    await load(csv('a.csv', [person('John', 'Smith', { email })]));
    const loaded = await load(csv('b.csv', [person('Jane', 'Smith', over)]), later);
    expect(loaded.quarantinedByReason).toEqual({ worked_out_name_differs_from_stored: 1 });
    expect((await exported()).map((row) => row.slice(0, 4))).toEqual([
      [email, 'John', 'Smith', 'Math Teacher'],
    ]);
  });

  it.each([
    ["Sean O'Brien", 'Sean', "O'Brien", 'Sean OBrien', 'Sean', 'OBrien', true],
    ['Ana de la Cruz', 'Ana', 'de la Cruz', 'Ana Dela Cruz', 'Ana', 'Dela Cruz', true],
    ['Ada Reed', 'Ada', 'Reed', 'Ada M. Reed', 'Ada M.', 'Reed', true],
    ['Ada M. Reed', 'Ada M.', 'Reed', 'Ada N. Reed', 'Ada N.', 'Reed', false],
    ['Ada M. Reed', 'Ada M.', 'Reed', 'Adam Reed', 'Adam', 'Reed', false],
    ['Bob Lee', 'Bob', 'Lee', 'Robert Lee', 'Robert', 'Lee', false],
    ['Ada Reed', 'Ada', 'Reed', 'A. Reed', 'A.', 'Reed', false],
  ])(
    'compares %s (%s, %s) with %s (%s, %s): same %s',
    async (name, first_name, last_name, nextName, nextFirst, nextLast, same) => {
      const email = at('x');
      await load(csv('a.csv', [person('A', 'B', { name, first_name, last_name, email })]));
      const next = { name: nextName, first_name: nextFirst, last_name: nextLast, email };
      const loaded = await load(csv('b.csv', [person('A', 'B', next)]), later);
      expect(loaded.quarantined).toBe(same ? 0 : 1);
    },
  );

  it('judges a mail domain by the newest result of each address, at whichever employer', async () => {
    const at60 = (organization: string, result: string): Row[] =>
      Array.from({ length: 60 }, (_value, index) =>
        person(`P${index}`, 'Reed', {
          organization,
          result,
          email: `p${index}@shared.example.org`,
        }),
      );
    const bo = person('Bo', 'Lee', { organization: 'Beta', email: 'bo@shared.example.org' });
    const first = await load(csv('a.csv', [...at60('Alpha', 'unknown'), bo]));
    expect(first.verdicts?.recorded).toHaveLength(1);
    const added = person('Cy', 'Fox', {
      organization: 'Beta',
      result: 'unknown',
      email: 'cy@shared.example.org',
    });
    const second = await load(csv('b.csv', [...at60('Beta', 'ok'), added]), later);
    expect(second.verdicts?.withdrawn).toEqual([
      { domain: 'shared.example.org', checked: 62, inconclusive: 1 },
    ]);
    expect(await emails()).not.toContain('cy@shared.example.org');
  });

  it('leaves no partial file behind an export that is refused at once', async () => {
    const refusing: SqlClient = { query: () => Promise.resolve({ rows: [] }) };
    for (let index = 0; index < 100; index += 1)
      await expect(
        runContactsCommand(
          [
            'export',
            '--state',
            'TX',
            '--purpose',
            'nope',
            '--output',
            join(directory, `out${index}.csv`),
            '--by',
            'op',
          ],
          {
            client: refusing,
            settings,
            seedReference: () => Promise.resolve({}),
            print: () => undefined,
          },
        ),
      ).rejects.toThrow(/not active and approved/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readdirSync(directory)).toEqual([]);
  });

  it('settles an employer on a domain another one owns only once its own record has the domain', async () => {
    await organization({ name: 'Alpha', domains: ['shared.example.org'] });
    const beta = await organization({ name: 'Beta', domains: ['beta.example.org'] });
    const file = csv('a.csv', [
      person('Bo', 'Lee', { organization: 'Beta', email: 'bo@shared.example.org' }),
    ]);
    for (const nameMatches of ['set_aside', 'accept', 'keep_apart'] as const)
      expect((await load(file, { apply: false, nameMatches })).quarantinedByReason).toEqual({
        organization_domain_and_name_disagree: 1,
      });
    await database.query(
      `update organizations set email_domains = email_domains || 'shared.example.org'::text where id = $1`,
      [beta],
    );
    expect((await load(file)).people.created).toBe(1);

    const gamma = csv('b.csv', [
      person('Cy', 'Fox', { organization: 'Gamma', email: 'cy@shared.example.org' }),
    ]);
    expect((await load(gamma, later)).quarantinedByReason).toEqual({
      organization_domain_matches_several: 1,
    });
    expect((await load(gamma, { ...later, nameMatches: 'keep_apart' })).people.created).toBe(1);
  });

  it('sets a row aside when the address now belongs to another name', async () => {
    const email = at('jsmith');
    await load(csv('a.csv', [person('John', 'Smith', { email })]));
    const loaded = await load(
      csv('b.csv', [
        person('Jane', 'Smith', { email, title: 'Superintendent', result: 'catch_all' }),
      ]),
      later,
    );
    expect(loaded.quarantinedByReason).toEqual({ published_name_differs_from_stored: 1 });
    const held = await database.query(
      `select p.full_name_published as name, emp.title_published as title, ea.validation_status
       from people p join employment_assignments emp on emp.person_id = p.id
       join email_addresses ea on ea.person_id = p.id`,
    );
    expect(held.rows).toEqual([
      { name: 'John Smith', title: 'Math Teacher', validation_status: 'accept_all' },
    ]);
    const same = await load(csv('c.csv', [person('JOHN', 'Smith', { email, title: 'Aide' })]), {
      artifactId: 'file-3',
      verifiedOn: '2026-12-22',
    });
    expect(same).toMatchObject({ quarantined: 0, assignmentsChanged: 1 });
  });

  it('never merges employers on one mail domain without a yes, in one file or several', async () => {
    const on = (local: string): string => `${local}@esc.example.org`;
    const alpha = person('Ada', 'Reed', { organization: 'Alpha District', email: on('ada') });
    const beta = person('Bo', 'Lee', { organization: 'Beta District', email: on('bo') });
    const gamma = person('Cy', 'Fox', {
      organization: 'Gamma College',
      vertical: 'Higher Ed',
      email: on('cy'),
    });
    const employers = async () =>
      (await exported()).map((row) => `${row[0] ?? ''} ${row[4] ?? ''}`).sort();

    await load(csv('a.csv', [alpha]));
    const file = csv('b.csv', [beta, gamma]);
    for (const apply of [false, true]) {
      const asked = await load(file, { ...later, apply });
      expect(asked.organizations.matchedUnderAnotherName).toEqual([
        { stateCode: 'TX', fileName: 'Beta District', storedName: 'Alpha District' },
      ]);
      expect(asked.rejects).toEqual([
        { row: 1, reason: 'organization_matched_under_another_name' },
      ]);
    }
    expect(await employers()).toEqual([`${on('ada')} Alpha District`, `${on('cy')} Gamma College`]);
    await load(file, { ...later, nameMatches: 'keep_apart' });
    const apart = [
      `${on('ada')} Alpha District`,
      `${on('bo')} Beta District`,
      `${on('cy')} Gamma College`,
    ];
    expect(await employers()).toEqual(apart);

    await database.close();
    database = await TestDatabase.create({ sectors: [educationSectorPack] });
    await new ExportPurposeRepository(database).approve({
      code: 'test_outreach',
      description: 'made up purpose for tests',
      owner: 'tests',
      approvedBy: 'tests',
    });
    await load(csv('c.csv', [alpha, beta, gamma]));
    expect(await employers()).toEqual(apart);
  });

  it('uses the stored employer when the operator accepts the matches', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const renamed = { organization: 'Maple Valley ISD', title: 'Principal' };
    const file = csv('b.csv', [person('Ada', 'Reed', renamed), person('Bo', 'Lee', renamed)]);
    const args = ['import', file, '--artifact-id', 'b', '--verified-on', '2026-12-20'];
    const waiting = await run(...args, '--by', 'op', '--apply');
    expect(waiting.out).toMatchObject({ quarantined: 2, people: { created: 0 } });
    const accepted = await run(...args, '--by', 'op', '--apply', '--accept-name-matches');
    expect(accepted.out).toMatchObject({
      quarantined: 0,
      people: { created: 1, alreadyHeld: 1 },
      assignmentsChanged: 1,
    });
    expect(await database.count('organizations')).toBe(1);
    expect(await database.count('employment_assignments', `title_published = 'Principal'`)).toBe(2);
    await expect(
      run(...args, '--by', 'op', '--accept-name-matches', '--keep-name-matches-apart'),
    ).rejects.toThrow(/either/);
  });

  it('exports somebody who changed employer once, for the job seen most recently', async () => {
    const on = (local: string): string => `${local}@shared.example.org`;
    const movers = Array.from({ length: 8 }, (_value, index) => `M${index}`);
    await load(
      csv('a.csv', [
        ...movers.map((first) =>
          person(first, 'Reed', { organization: 'Alpha', email: on(first) }),
        ),
        person('Bo', 'Lee', { organization: 'Beta', email: on('bo') }),
      ]),
    );
    await load(
      csv('b.csv', [
        ...movers.map((first) =>
          person(first, 'Reed', { organization: 'Beta', title: 'Principal', email: on(first) }),
        ),
        person('Cy', 'Fox', { organization: 'Alpha', email: on('cy') }),
      ]),
      later,
    );
    const moved = (await exported()).filter((row) => row[2] === 'Reed');
    expect(moved).toHaveLength(movers.length);
    for (const row of moved) expect(row.slice(3, 5)).toEqual(['Principal', 'Beta']);
  });

  it.each([
    [
      'opted out',
      (address: string) =>
        new ComplianceRepository(database).addSuppression({
          scope: 'email',
          value: address,
          reason: 'asked just now',
          source: 'opt_out_request',
          createdBy: 'operator',
        }),
    ],
    [
      'was found invalid',
      (address: string) =>
        load(
          csv('b.csv', [
            person((address.split('.')[0] ?? '').toUpperCase(), 'Reed', { result: 'invalid' }),
          ]),
          later,
        ),
    ],
  ])(
    'does not keep a file when somebody on an earlier page %s while it was written',
    async (_name, stop) => {
      await load(
        csv(
          'a.csv',
          Array.from({ length: 6 }, (_value, index) => person(`P${index}`, 'Reed')),
        ),
      );
      let stopped = false;
      const calls: string[] = [];
      const attempt = new SendableExportRepository(database, undefined, 2).stream(
        { stateCode: 'TX', purpose: 'test_outreach', requestedBy: 'operator' },
        async (chunk) => {
          if (stopped || !chunk.includes('@')) return;
          stopped = true;
          await stop(chunk.split(',')[0] ?? '');
        },
        {
          close: () => Promise.resolve(void calls.push('close')),
          publish: () => Promise.resolve(void calls.push('publish')),
        },
      );
      await expect(attempt).rejects.toThrow(/1 of the addresses written may no longer/);
      expect(calls).toEqual(['close']);
      expect((await database.query('select status from exports')).rows).toEqual([
        { status: 'failed' },
      ]);

      expect(await exported()).toHaveLength(5);
      const proof = await database.query(
        `select bool_and(suppression_checked_at > created_at) as checked from exports
         where status = 'completed'`,
      );
      expect(proof.rows).toEqual([{ checked: true }]);
    },
  );

  it.each([
    ['names an office', { role: 'true' }, 'office_address_held_by_a_person'],
    ['has no page', { source_url: '' }, 'source_page_missing_or_not_a_web_address'],
  ])('keeps a newer result from a row that %s', async (_name, over, reason) => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    const loaded = await load(
      csv('b.csv', [person('Ada', 'Reed', { result: 'invalid', ...over })]),
      later,
    );
    expect(loaded.rejects).toEqual([{ row: 1, reason }]);
    expect(loaded.validationResultsAdded).toBe(1);
    expect(await emails()).toEqual([at('ben.stone')]);
    const history = await database.query(
      `select r.status, r.provider_request_id from email_validation_results r
       join email_addresses ea on ea.id = r.email_address_id
       where ea.address_normalized = $1 order by r.validated_at`,
      [at('ada.reed')],
    );
    expect(history.rows).toEqual([
      { status: 'valid', provider_request_id: 'file-1' },
      { status: 'invalid', provider_request_id: 'file-2' },
    ]);
  });

  it.each([1, 1_000])(
    'takes the least sendable result when one file disagrees with itself, %i rows at a time',
    async (batchSize) => {
      await load(
        csv('a.csv', [
          person('Ada', 'Reed', { result: 'ok' }),
          person('Ada', 'Reed', { result: 'invalid' }),
          person('Ben', 'Stone', { result: 'invalid', source_url: '' }),
          person('Ben', 'Stone', { result: 'ok' }),
          person('Cy', 'Vale'),
        ]),
        { batchSize },
      );
      expect(await emails()).toEqual([at('cy.vale')]);
      // Both answers are kept, and the one from the row set aside says so.
      expect(await database.count('email_validation_results', `raw ? 'rowSetAside'`)).toBe(2);
      expect(await database.count('email_validation_results', `not raw ? 'rowSetAside'`)).toBe(3);
    },
  );

  it('takes both addresses of one person in one file, with one phone and two titles', async () => {
    await load(csv('z.csv', [person('Zed', 'Zane')]), { artifactId: 'file-0' });
    const personId = await collected([at('ada.reed'), at('areed')]);
    const phone = '555-010-0001';
    const loaded = await load(
      csv('a.csv', [
        person('Ada', 'Reed', { phone, title: 'Coach' }),
        person('Ada', 'Reed', { phone, title: 'Principal', email: at('areed') }),
      ]),
    );
    expect(loaded).toMatchObject({ quarantined: 0, phonesAdded: 1 });
    const jobs = await database.query(
      'select title_published from employment_assignments where person_id = $1',
      [personId],
    );
    expect(jobs.rows).toEqual([{ title_published: 'Principal' }]);
  });

  it('puts an ended job back in force when a newer file says it again', async () => {
    await load(csv('z.csv', [person('Zed', 'Zane')]), { artifactId: 'file-0' });
    const job = (
      await database.query<{ unit: string; title: string }>(
        `select organizational_unit_id as unit, title_normalized as title
         from employment_assignments`,
      )
    ).rows[0];
    const personId = await collected([at('ada.reed')], {
      titlePublished: 'Math Teacher',
      titleNormalized: job?.title ?? '',
      organizationalUnitId: job?.unit ?? null,
      assignmentStatus: 'historical',
    });
    const jobs = async () =>
      (
        await database.query(
          `select assignment_status as status, title_published as title
           from employment_assignments where person_id = $1`,
          [personId],
        )
      ).rows;
    await load(csv('o.csv', [person('Ada', 'Reed')]), {
      artifactId: 'older',
      verifiedOn: '2026-05-01',
    });
    expect(await jobs()).toEqual([{ status: 'historical', title: 'Math Teacher' }]);
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    expect(await jobs()).toEqual([{ status: 'active', title: 'Math Teacher' }]);
  });

  it('sets aside a value the database cannot hold and stores the rest', async () => {
    const loaded = await load(
      csv('a.csv', [
        person('Ada', 'Reed', { title: 'Math\u0000 Teacher' }),
        person('Ben', 'Stone', {
          source_url: `https://maple.example.org/${'a1b2c3d4e5'.repeat(900)}`,
        }),
        person('Cy', 'Vale', { unit: 'x'.repeat(1_001) }),
        person('Di', 'West', {
          organization: `District ${'y'.repeat(980)}`,
          email: 'di@long.example.org',
          source_url: `https://maple.example.org/${Array.from({ length: 1_950 }, (_v, i) => ((i * 7919) % 36).toString(36)).join('')}`,
        }),
        person('Eve', 'Hart'),
      ]),
    );
    expect(loaded.rejects).toEqual([
      { row: 1, reason: 'value_cannot_be_stored' },
      { row: 2, reason: 'value_too_long' },
      { row: 3, reason: 'value_too_long' },
    ]);
    expect(loaded.people.created).toBe(2);
  });

  it('names the rows of a batch that could not be written', async () => {
    const failing: SqlClient = {
      query: (text, params) =>
        text.includes('insert into people') && JSON.stringify(params).includes('P3')
          ? Promise.reject(new Error('no room'))
          : database.query(text, params),
    };
    await expect(
      importContactFile(
        failing,
        settings,
        {
          filePath: csv(
            'a.csv',
            Array.from({ length: 6 }, (_value, index) => person(`P${index}`, 'Reed')),
          ),
          artifactId: 'file-1',
          verifiedOn: '2026-12-01',
          apply: true,
          recordedBy: 'operator',
          batchSize: 3,
        },
        fixedClock(NOW),
      ),
    ).rejects.toThrow('nothing was stored from rows 4 to 6: no room');
    expect(await database.count('people')).toBe(3);
  });

  it('writes thousands of stops in a few short transactions and keeps the audit chain', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const transactions: string[][] = [];
    const counted: SqlClient = {
      query: (text, params) => database.query(text, params),
      transaction: (work) =>
        database.transaction((tx) => {
          const statements: string[] = [];
          transactions.push(statements);
          return work({
            query: (text, params) => {
              statements.push(text);
              return tx.query(text, params);
            },
          });
        }),
    };
    const file = report(
      ...Array.from({ length: 1_200 }, (_value, index) => `${at(`b${index}`)},2026-12-10,bounced`),
      ...Array.from({ length: 600 }, (_value, index) => `${at(`c${index}`)},2026-12-10,complained`),
      `${at('ada.reed')},2026-12-10,complained`,
    );
    const loaded = await loadReport(file, counted);
    expect(loaded).toMatchObject({ suppressionsAdded: 1_801, complaintsToReview: 600 });
    expect(Math.max(...transactions.map((statements) => statements.length))).toBeLessThan(12);
    expect(transactions.length).toBeLessThan(10);
    // The lock every other audit write waits for is taken by the last statement.
    for (const statements of transactions)
      expect(
        statements.slice(0, -1).some((statement) => statement.includes('audit_event_append')),
      ).toBe(false);
    const compliance = new ComplianceRepository(database);
    expect(await compliance.verifyAuditChain()).toEqual({ valid: true, brokenAtId: null });
    expect(await database.count('audit_events', `action = 'suppression.added'`)).toBe(1_802);
    const before = await everything();
    expect(await loadReport(file, counted)).toMatchObject({
      alreadyKnown: 1_801,
      suppressionsAdded: 0,
    });
    expect(await everything()).toEqual(before);
  });

  it('resolves complaints one at a time when the batch fails, and retries what is left', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    let broken = true;
    const failing: SqlClient = {
      query: (text, params) => database.query(text, params),
      transaction: (work) =>
        database.transaction((tx) =>
          work({
            query: (text, params) => {
              const isBen = JSON.stringify(params ?? []).includes(at('ben.stone'));
              if (broken && text.includes('insert into suppression_entries') && isBen)
                return Promise.reject(new Error('no room'));
              return tx.query(text, params);
            },
          }),
        ),
    };
    const file = report(
      `${at('ada.reed')},2026-12-10,complained`,
      `${at('ben.stone')},2026-12-10,complained`,
    );
    expect(await loadReport(file, failing)).toMatchObject({
      recorded: { complained: 1 },
      failedComplaints: 1,
    });
    expect(await emails()).toEqual([at('ben.stone')]);
    broken = false;
    expect(await loadReport(file, failing)).toMatchObject({
      recorded: { complained: 1 },
      failedComplaints: 0,
    });
    expect(await emails()).toEqual([]);
  });

  it('reaches an imported employer by its state and, until somebody links one, not by county', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed')]));
    const area = async (type: string, parent: string | null): Promise<string> =>
      (
        await database.query<{ id: string }>(
          `insert into geographic_areas (
             area_type_code, name, name_normalized, parent_area_id, state_code
           ) values ($1, 'Maple', 'maple', $2, 'TX') returning id`,
          [type, parent],
        )
      ).rows[0]?.id as string;
    const state = await area('state', null);
    const county = await area('county', state);
    const suppress = (geographicAreaId: string) =>
      new ComplianceRepository(database).addSuppression({
        scope: 'geographic_area',
        value: geographicAreaId,
        geographicAreaId,
        reason: 'asked',
        source: 'opt_out_request',
        createdBy: 'operator',
      });
    await suppress(county);
    expect(await emails()).toEqual([at('ada.reed')]);
    await database.query('update organization_locations set geographic_area_id = $1', [county]);
    expect(await emails()).toEqual([]);
    await database.query('update organization_locations set geographic_area_id = null');
    await suppress(state);
    expect(await emails()).toEqual([]);
  });

  it('cites for each title and unit the file that gave it', async () => {
    await load(csv('a.csv', [person('Ada', 'Reed'), person('Ben', 'Stone')]));
    await load(
      csv('b.csv', [
        person('Ada', 'Reed', { title: '', unit: 'South Building' }),
        person('Ben', 'Stone', { title: 'Principal', unit: '' }),
      ]),
      later,
    );
    const cited = await database.query(
      `select p.first_name, emp.title_published as title, title_file.artifact_id as title_from,
              unit.name as unit, unit_file.artifact_id as unit_from
       from people p
       join employment_assignments emp on emp.person_id = p.id
       join organizational_units unit on unit.id = emp.organizational_unit_id
       join supplied_files title_file on title_file.source_document_id = emp.source_document_id
       join source_observations seen on seen.entity_type = 'employment_assignment'
         and seen.entity_id = emp.id and seen.field = 'organizational_unit'
         and seen.value_normalized = unit.name
       join supplied_files unit_file
         on unit_file.source_document_version_id = seen.source_document_version_id
       order by 1`,
    );
    expect(cited.rows).toEqual([
      {
        first_name: 'Ada',
        title: 'Math Teacher',
        title_from: 'file-1',
        unit: 'South Building',
        unit_from: 'file-2',
      },
      {
        first_name: 'Ben',
        title: 'Principal',
        title_from: 'file-2',
        unit: 'North Building',
        unit_from: 'file-1',
      },
    ]);
  });
});
