#!/usr/bin/env node
import { buildTaxonomy } from '@public-workforce/crawler-worker';
import { PostgresClient, seedReferenceData } from '@public-workforce/database';
import { USAGE, runContactsCommand } from '../commands.js';
import { buildContactImportSettings } from '../settings.js';

const args = process.argv.slice(2).filter((value, index) => !(index === 0 && value === '--'));
if (args.length === 0 || args.includes('--help')) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const databaseUrl = process.env['DATABASE_URL'];
if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
  process.stderr.write('DATABASE_URL is required; no database is ever selected implicitly\n');
  process.exit(1);
}

const taxonomy = buildTaxonomy();
const client = new PostgresClient({
  connectionString: databaseUrl,
  max: 2,
  statementTimeoutMs: 120_000,
});
try {
  process.exitCode = await runContactsCommand(args, {
    client,
    settings: buildContactImportSettings(taxonomy),
    seedReference: async () => ({ seeded: await seedReferenceData(client, taxonomy) }),
    print: (line) => process.stdout.write(`${line}\n`),
  });
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await client.close();
}
