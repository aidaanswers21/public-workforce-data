import type * as Fs from 'node:fs';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildTaxonomy } from '@public-workforce/crawler-worker';
import { csvRow, fixedClock } from '@public-workforce/core';
import { ExportPurposeRepository, TestDatabase } from '@public-workforce/database';
import { educationSectorPack } from '@public-workforce/sector-education';
import { runContactsCommand } from './commands.js';
import { importContactFile } from './import-contacts.js';
import { CONTACT_FILE_COLUMNS } from './prepare-row.js';
import { buildContactImportSettings } from './settings.js';

/** A disk that takes the header and is then full. */
vi.mock('node:fs', async (load) => {
  const real = await load<typeof Fs>();
  return {
    ...real,
    createWriteStream: (...args: Parameters<typeof real.createWriteStream>) => {
      const stream = real.createWriteStream(...args);
      if (!String(args[0]).endsWith('.partial')) return stream;
      const write = stream._write.bind(stream);
      let writes = 0;
      stream._write = (chunk, encoding, done) => {
        writes += 1;
        if (writes === 1) write(chunk, encoding, done);
        else done(new Error('ENOSPC: no space left on device'));
      };
      return stream;
    },
  };
});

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

it('removes the partial file and marks the export failed when the disk is full', async () => {
  const file = join(directory, 'a.csv');
  const row: Record<string, string> = {
    state: 'TX',
    vertical: 'K-12',
    organization: 'Maple Valley District',
    first_name: 'Ada',
    last_name: 'Reed',
    email: 'ada.reed@maple.example.org',
    result: 'ok',
    source_url: 'https://maple.example.org/people/ada',
  };
  writeFileSync(
    file,
    `${csvRow([...CONTACT_FILE_COLUMNS])}\n${csvRow(CONTACT_FILE_COLUMNS.map((column) => row[column] ?? ''))}\n`,
  );
  await importContactFile(
    database,
    settings,
    { filePath: file, artifactId: 'a', verifiedOn: '2026-12-01', apply: true, recordedBy: 'op' },
    fixedClock('2026-12-31T12:00:00.000Z'),
  );
  await new ExportPurposeRepository(database).approve({
    code: 'test_use',
    description: 'made up purpose for tests',
    owner: 'tests',
    approvedBy: 'tests',
  });
  const output = join(directory, 'out.csv');
  await expect(
    runContactsCommand(
      ['export', '--state', 'TX', '--purpose', 'test_use', '--output', output, '--by', 'op'],
      {
        client: database,
        settings,
        seedReference: () => Promise.resolve({}),
        print: () => undefined,
      },
    ),
  ).rejects.toThrow('ENOSPC');
  expect(existsSync(output)).toBe(false);
  expect(readdirSync(directory)).toEqual(['a.csv']);
  expect((await database.query('select status from exports')).rows).toEqual([{ status: 'failed' }]);
});
