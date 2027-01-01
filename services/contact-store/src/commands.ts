import { createWriteStream, existsSync, type WriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { isSyntacticallyValidEmail, type Clock } from '@public-workforce/core';
import {
  ComplianceRepository,
  EmailDomainVerdictRepository,
  SendableExportRepository,
  type SqlClient,
} from '@public-workforce/database';
import { SUPPRESSION_SOURCES } from '@public-workforce/shared-types';
import { importContactFile, type ContactImportSettings } from './import-contacts.js';
import { importContactReports } from './import-reports.js';

export const USAGE = `pnpm contacts <command>

  import <file.csv> --artifact-id ID --verified-on YYYY-MM-DD --by NAME [--apply]
         [--note TEXT] [--archive-key KEY] [--include-without-email] [--quarantine PATH]
         [--accept-name-matches | --keep-name-matches-apart]
  report <file.csv|file.ndjson> --reported-by SYSTEM --by NAME
         [--artifact-id ID] [--note TEXT] [--archive-key KEY] [--quarantine PATH]
  suppress (--email ADDRESS | --domain DOMAIN) --reason TEXT --by NAME [--source SOURCE]
  verdicts list
  verdicts evaluate --by NAME
  verdicts record --domain DOMAIN --reason TEXT --by NAME
  verdicts revoke --domain DOMAIN --reason TEXT --by NAME
  export --state XX --purpose CODE --output PATH --by NAME
         [--limit N] [--min-rest-days N] [--organization ID] [--status valid,accept_all,unknown]
  seed-reference

import reads only and reports what it would do until --apply is given.
Every other command that changes something does so at once.
report exits with an error when any row was not applied as written.
import exits with an error when rows of the file may be missing from it.`;

export interface CommandContext {
  client: SqlClient;
  settings: ContactImportSettings;
  seedReference: () => Promise<Record<string, unknown>>;
  print: (line: string) => void;
  clock?: Clock;
}

/** Runs one command and returns the exit code. Throws on anything it refuses. */
export async function runContactsCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<number> {
  const [command, ...rest] = args;
  const print = (value: unknown): void => context.print(JSON.stringify(value, null, 2));
  switch (command) {
    case 'import':
      return runImport(rest, context, print);
    case 'report':
      return runReport(rest, context, print);
    case 'suppress':
      return runSuppress(rest, context, print);
    case 'verdicts':
      return runVerdicts(rest, context, print);
    case 'export':
      return runExport(rest, context, print);
    case 'seed-reference':
      read(rest, {}, 0);
      print(await context.seedReference());
      return 0;
    default:
      throw new Error(`unknown command "${command ?? ''}"\n\n${USAGE}`);
  }
}

type Print = (value: unknown) => void;

async function runImport(
  args: readonly string[],
  context: CommandContext,
  print: Print,
): Promise<number> {
  const { values, positionals } = read(
    args,
    {
      'artifact-id': { type: 'string' },
      'verified-on': { type: 'string' },
      by: { type: 'string' },
      apply: { type: 'boolean' },
      note: { type: 'string' },
      'archive-key': { type: 'string' },
      'include-without-email': { type: 'boolean' },
      'accept-name-matches': { type: 'boolean' },
      'keep-name-matches-apart': { type: 'boolean' },
      quarantine: { type: 'string' },
    },
    1,
  );
  const accept = values['accept-name-matches'] === true;
  const keepApart = values['keep-name-matches-apart'] === true;
  if (accept && keepApart)
    throw new Error('give either --accept-name-matches or --keep-name-matches-apart');
  const filePath = existingFile(positionals[0]);
  const apply = values['apply'] === true;
  const note = text(values, 'note');
  const archiveKey = text(values, 'archive-key');
  const quarantine = quarantineFile(
    text(values, 'quarantine') ?? `${filePath}.${apply ? 'applied' : 'dry-run'}.quarantine.ndjson`,
    filePath,
  );
  try {
    const summary = await importContactFile(
      context.client,
      context.settings,
      {
        filePath,
        artifactId: required(values, 'artifact-id'),
        verifiedOn: required(values, 'verified-on'),
        recordedBy: required(values, 'by'),
        apply,
        nameMatches: accept ? 'accept' : keepApart ? 'keep_apart' : 'set_aside',
        includeWithoutEmail: values['include-without-email'] === true,
        ...(note === undefined ? {} : { operatorNote: note }),
        ...(archiveKey === undefined ? {} : { archiveKey }),
        onReject: quarantine.write,
      },
      context.clock,
    );
    print({
      ...summary,
      quarantineFile: quarantine.path,
      ...(apply && archiveKey === undefined
        ? { warning: 'no --archive-key given: where the original file is kept was not recorded' }
        : {}),
      ...(apply ? {} : { next: 'nothing was written; add --apply to load the file' }),
    });
    return summary.rowsPossiblyMissing === 0 ? 0 : 1;
  } finally {
    await quarantine.close();
  }
}

async function runReport(
  args: readonly string[],
  context: CommandContext,
  print: Print,
): Promise<number> {
  const { values, positionals } = read(
    args,
    {
      'reported-by': { type: 'string' },
      by: { type: 'string' },
      'artifact-id': { type: 'string' },
      note: { type: 'string' },
      'archive-key': { type: 'string' },
      quarantine: { type: 'string' },
    },
    1,
  );
  const filePath = existingFile(positionals[0]);
  const artifactId = text(values, 'artifact-id');
  const note = text(values, 'note');
  const archiveKey = text(values, 'archive-key');
  const quarantine = quarantineFile(
    text(values, 'quarantine') ?? `${filePath}.quarantine.ndjson`,
    filePath,
  );
  try {
    const summary = await importContactReports(
      context.client,
      {
        filePath,
        reportedBy: required(values, 'reported-by'),
        recordedBy: required(values, 'by'),
        ...(artifactId === undefined ? {} : { artifactId }),
        ...(note === undefined ? {} : { operatorNote: note }),
        ...(archiveKey === undefined ? {} : { archiveKey }),
        onReject: quarantine.write,
      },
      context.clock,
    );
    print({ ...summary, quarantineFile: quarantine.path });
    return summary.failedComplaints + summary.rejected === 0 ? 0 : 1;
  } finally {
    await quarantine.close();
  }
}

async function runSuppress(
  args: readonly string[],
  context: CommandContext,
  print: Print,
): Promise<number> {
  const { values } = read(
    args,
    {
      email: { type: 'string' },
      domain: { type: 'string' },
      reason: { type: 'string' },
      by: { type: 'string' },
      source: { type: 'string' },
    },
    0,
  );
  const email = text(values, 'email');
  const domain = text(values, 'domain');
  if ((email === undefined) === (domain === undefined))
    throw new Error('give either --email or --domain');
  const scope = email === undefined ? 'domain' : 'email';
  const value = (email ?? domain ?? '').toLowerCase().replace(scope === 'domain' ? /^@/ : /$^/, '');
  if (!isSyntacticallyValidEmail(scope === 'email' ? value : `someone@${value}`))
    throw new Error(`"${value}" is not a usable ${scope}`);
  const sourceText = text(values, 'source') ?? 'manual_review';
  const source = SUPPRESSION_SOURCES.find((known) => known === sourceText);
  if (source === undefined)
    throw new Error(`--source has to be one of ${SUPPRESSION_SOURCES.join(', ')}`);
  const suppressionEntryId = await new ComplianceRepository(context.client).addSuppression({
    scope,
    value,
    reason: required(values, 'reason'),
    source,
    createdBy: required(values, 'by'),
  });
  print({ suppressionEntryId, scope, value, source });
  return 0;
}

async function runVerdicts(
  args: readonly string[],
  context: CommandContext,
  print: Print,
): Promise<number> {
  const [action, ...rest] = args;
  const verdicts = new EmailDomainVerdictRepository(context.client, context.clock);
  if (action === 'list') {
    read(rest, {}, 0);
    print(await verdicts.listActive());
    return 0;
  }
  if (action === 'evaluate') {
    const { values } = read(rest, { by: { type: 'string' } }, 0);
    print(await verdicts.evaluate({ actor: required(values, 'by') }));
    return 0;
  }
  if (action === 'record' || action === 'revoke') {
    const { values } = read(
      rest,
      { domain: { type: 'string' }, reason: { type: 'string' }, by: { type: 'string' } },
      0,
    );
    const input = {
      domain: required(values, 'domain'),
      reason: required(values, 'reason'),
      actor: required(values, 'by'),
    };
    print({ action, domain: input.domain, verdictId: await verdicts[action](input) });
    return 0;
  }
  throw new Error(`unknown verdicts action "${action ?? ''}"\n\n${USAGE}`);
}

async function runExport(
  args: readonly string[],
  context: CommandContext,
  print: Print,
): Promise<number> {
  const { values } = read(
    args,
    {
      state: { type: 'string' },
      purpose: { type: 'string' },
      output: { type: 'string' },
      by: { type: 'string' },
      limit: { type: 'string' },
      'min-rest-days': { type: 'string' },
      organization: { type: 'string' },
      status: { type: 'string' },
    },
    0,
  );
  const output = resolve(required(values, 'output'));
  if (existsSync(output)) throw new Error(`${output} already exists`);
  const limit = wholeNumber(values, 'limit');
  const minRestDays = wholeNumber(values, 'min-rest-days');
  const organizationId = text(values, 'organization');
  const statuses = text(values, 'status')
    ?.split(',')
    .map((status) => status.trim());

  // Written beside the target and moved into place, so a run that fails never
  // leaves half a list that looks like a whole one.
  const partial = `${output}.partial`;
  const stream = createWriteStream(partial, { mode: 0o600 });
  const write = writer(stream);
  let published = false;
  try {
    const result = await new SendableExportRepository(context.client, context.clock).stream(
      {
        stateCode: required(values, 'state'),
        purpose: required(values, 'purpose'),
        requestedBy: required(values, 'by'),
        filePath: output,
        ...(limit === undefined ? {} : { limit }),
        ...(minRestDays === undefined ? {} : { minRestDays }),
        ...(organizationId === undefined ? {} : { organizationId }),
        ...(statuses === undefined ? {} : { statuses }),
      },
      write,
      {
        close: () => close(stream),
        publish: async () => {
          await rename(partial, output);
          published = true;
        },
      },
    );
    print({ ...result, output });
    return 0;
  } catch (error) {
    // Destroyed while it is still opening, it would make the file after the removal.
    await new Promise<void>((done) => {
      if (stream.closed) return done();
      stream.once('close', done);
      stream.destroy();
    });
    await rm(published ? output : partial, { force: true });
    throw error;
  }
}

function read(
  args: readonly string[],
  options: NonNullable<ParseArgsConfig['options']>,
  positionalCount: number,
): { values: Record<string, unknown>; positionals: string[] } {
  const parsed = parseArgs({ args: [...args], options, allowPositionals: true, strict: true });
  if (parsed.positionals.length !== positionalCount)
    throw new Error(
      positionalCount === 0
        ? `unexpected "${parsed.positionals.join(' ')}"`
        : `name exactly one file\n\n${USAGE}`,
    );
  return { values: parsed.values, positionals: parsed.positionals };
}

function text(values: Record<string, unknown>, key: string): string | undefined {
  const value = values[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function required(values: Record<string, unknown>, key: string): string {
  const value = text(values, key);
  if (value === undefined) throw new Error(`--${key} is required`);
  return value;
}

function wholeNumber(values: Record<string, unknown>, key: string): number | undefined {
  const value = text(values, key);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`--${key} has to be a whole number`);
  return Number(value);
}

function existingFile(value: string | undefined): string {
  const path = resolve(value ?? '');
  if (value === undefined || !existsSync(path)) throw new Error(`no such file: ${path}`);
  return path;
}

/** Row number and reason only. The values stay in the original, in private storage. */
function quarantineFile(
  value: string,
  source: string,
): {
  path: string;
  write: (entry: { row: number; reason: string }) => Promise<void>;
  close: () => Promise<void>;
} {
  const path = resolve(value);
  if (path === source) throw new Error('the quarantine file cannot be the file being read');
  const stream = createWriteStream(path, { mode: 0o600 });
  const write = writer(stream);
  return {
    path,
    write: (entry) => write(`${JSON.stringify(entry)}\n`),
    close: () => close(stream),
  };
}

function writer(stream: WriteStream): (chunk: string) => Promise<void> {
  // The write or the close that failed rejects, and that is where it is handled.
  // Without a listener the same error would also end the process.
  stream.on('error', () => undefined);
  return (chunk) =>
    new Promise((resolveWrite, rejectWrite) => {
      stream.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
}

async function close(stream: WriteStream): Promise<void> {
  if (stream.errored !== null) throw stream.errored;
  stream.end();
  await finished(stream);
}
