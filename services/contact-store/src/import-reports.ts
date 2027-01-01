import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { isSyntacticallyValidEmail, type Clock } from '@public-workforce/core';
import {
  ContactReportRepository,
  SuppliedFileRepository,
  type ContactReport,
  type ReportOutcome,
  type SqlClient,
} from '@public-workforce/database';
import { CONTACT_REPORT_KINDS, type ContactReportKind } from '@public-workforce/shared-types';
import { readDelimited } from './delimited.js';

const BATCH_SIZE = 2_000;
/** Smaller, because every other audit write waits while a batch of stops commits. */
const STOP_BATCH_SIZE = 500;
const STOP_SUFFIX = '_on_a_stop_request';
const COLUMNS = ['address', 'timestamp', 'kind'] as const;
/**
 * How people's addresses look. Mail allows more, but `'ada@`, `=ada@` and
 * `bounce+ada=example.org@` are what a spreadsheet or a mail server makes of
 * somebody else's address, and a stop has to reach the right person.
 */
const PLAIN_ADDRESS = /^[a-z0-9_][a-z0-9._+'&-]*@/;

interface ReportRow {
  values: Record<string, unknown> | null;
  /** Why this row may hold another one, or none of its values be in its place. */
  hides: string | null;
}

export interface ContactReportInput {
  filePath: string;
  /** The system or person the report came from. */
  reportedBy: string;
  recordedBy: string;
  /** Defaults to one derived from the contents, so the same file is the same report. */
  artifactId?: string;
  operatorNote?: string;
  archiveKey?: string;
  onReject?: (entry: { row: number; reason: string }) => void | Promise<void>;
}

export interface ContactReportSummary {
  artifactId: string;
  rows: number;
  recorded: Record<ContactReportKind, number>;
  alreadyKnown: number;
  suppressionsAdded: number;
  rejected: number;
  rejectedByReason: Record<string, number>;
  /** Rows that are, hold or may hide a stop that could not be applied for certain. */
  possibleStopsNotApplied: number;
  /** Stops applied although their time could not be read. Dated when loaded. */
  stopsWithUnreadableTime: number;
  /** Complaints whose opt-out could not be written. Loading the file again retries them. */
  failedComplaints: number;
  /** Address suppressed, but nobody or several people hold it. */
  complaintsToReview: number;
}

/**
 * Read a report from the separate system that contacts people.
 *
 * A file, and only a file: nothing here listens, queues or calls out. Loading
 * the same report twice, or two reports that overlap, adds nothing the second
 * time.
 */
export async function importContactReports(
  client: SqlClient,
  input: ContactReportInput,
  clock: Clock = () => new Date(),
): Promise<ContactReportSummary> {
  const reportedBy = input.reportedBy.trim();
  const recordedBy = input.recordedBy.trim();
  if (reportedBy.length === 0) throw new Error('say which system or person reported this');
  if (recordedBy.length === 0) throw new Error('say who is loading the report');

  const isNdjson = /\.(ndjson|jsonl)$/i.test(input.filePath);
  const sha256 = await hashFile(input.filePath);
  const file = await new SuppliedFileRepository(client, clock).record({
    kind: 'contact_report',
    artifactId: input.artifactId?.trim() || `contact-report-${sha256.slice(0, 24)}`,
    sha256,
    verifiedOn: null,
    operatorNote: input.operatorNote ?? null,
    recordedBy,
    contentType: isNdjson ? 'application/x-ndjson' : 'text/csv',
    storageKey: input.archiveKey ?? null,
  });
  const source = { reportedBy, recordedBy, sourceDocumentId: file.sourceDocumentId };
  const reports = new ContactReportRepository(client);
  const now = clock();

  const summary: ContactReportSummary = {
    artifactId: file.artifactId,
    rows: 0,
    recorded: { contacted: 0, bounced: 0, opted_out: 0, complained: 0 },
    alreadyKnown: 0,
    suppressionsAdded: 0,
    rejected: 0,
    rejectedByReason: {},
    possibleStopsNotApplied: 0,
    stopsWithUnreadableTime: 0,
    failedComplaints: 0,
    complaintsToReview: 0,
  };
  const tally = (kind: ContactReportKind, asked: number, outcome: ReportOutcome): void => {
    summary.recorded[kind] += outcome.recorded;
    summary.alreadyKnown += asked - outcome.recorded;
    summary.suppressionsAdded += outcome.suppressed;
  };

  const waiting: Record<ContactReportKind, ContactReport[]> = {
    contacted: [],
    bounced: [],
    opted_out: [],
    complained: [],
  };
  const flush = async (kind: ContactReportKind): Promise<void> => {
    const batch = waiting[kind];
    waiting[kind] = [];
    if (batch.length === 0) return;
    if (kind === 'contacted') {
      tally(kind, batch.length, await reports.recordContacted(batch, source));
    } else if (kind === 'complained') {
      const outcome = await reports.recordComplaints(batch, source);
      tally(kind, batch.length - outcome.failed, outcome);
      summary.failedComplaints += outcome.failed;
      summary.complaintsToReview += outcome.needsReview;
    } else {
      tally(
        kind,
        batch.length,
        await reports.recordStops(
          batch.map((report) => ({ ...report, kind })),
          source,
        ),
      );
    }
  };

  const reject = async (reason: string): Promise<void> => {
    summary.rejected += 1;
    summary.rejectedByReason[reason] = (summary.rejectedByReason[reason] ?? 0) + 1;
    if (reason.endsWith(STOP_SUFFIX)) summary.possibleStopsNotApplied += 1;
    await input.onReject?.({ row: summary.rows, reason });
  };

  for await (const { values, hides } of isNdjson
    ? readNdjson(input.filePath)
    : readCsv(input.filePath)) {
    summary.rows += 1;
    const outcome = readReport(values, now, file.recordedAt);
    if (hides !== null) {
      // The row is not trusted, but a stop it does state is applied all the same.
      await reject(`${hides}${STOP_SUFFIX}`);
      if ('reason' in outcome || outcome.kind === 'contacted') continue;
    } else if ('reason' in outcome) {
      await reject(outcome.reason);
      continue;
    }
    if (outcome.timeUnreadable === true) summary.stopsWithUnreadableTime += 1;
    waiting[outcome.kind].push(outcome);
    const size = outcome.kind === 'contacted' ? BATCH_SIZE : STOP_BATCH_SIZE;
    if (waiting[outcome.kind].length >= size) await flush(outcome.kind);
  }
  for (const kind of CONTACT_REPORT_KINDS) await flush(kind);
  if (summary.rows === 0) throw new Error('the report has no rows');

  // A file is only finished when every stop in it was honoured.
  if (summary.failedComplaints === 0 && summary.possibleStopsNotApplied === 0)
    await new SuppliedFileRepository(client, clock).complete(file.id, {
      rows: summary.rows,
      recorded: summary.recorded,
      rejected: summary.rejected,
      rejectedByReason: summary.rejectedByReason,
      stopsWithUnreadableTime: summary.stopsWithUnreadableTime,
    });
  return summary;
}

/**
 * One row, or why it was not used.
 *
 * A row that is a stop, or that may be one because its kind is not known, is
 * never set aside without saying so in the reason.
 */
function readReport(
  values: Readonly<Record<string, unknown>> | null,
  now: Date,
  loadedAt: string,
): ContactReport | { reason: string } {
  if (values === null) return { reason: `line_not_readable${STOP_SUFFIX}` };
  const text = (column: (typeof COLUMNS)[number]): string => {
    const value = values[column];
    return typeof value === 'string' ? value.trim() : '';
  };
  const kind = CONTACT_REPORT_KINDS.find((known) => known === text('kind').toLowerCase());
  if (kind === undefined) return { reason: `kind_not_known${STOP_SUFFIX}` };
  const isStop = kind !== 'contacted';
  const addressNormalized = readAddress(text('address'));
  if (addressNormalized === null || !isSyntacticallyValidEmail(addressNormalized))
    return { reason: `address_not_usable${isStop ? STOP_SUFFIX : ''}` };
  if (isStop && !PLAIN_ADDRESS.test(addressNormalized))
    return { reason: `address_not_clear${STOP_SUFFIX}` };
  const occurredAt = readTimestamp(text('timestamp'));
  if (occurredAt === null)
    // Dated by the file's first load, so loading it again is the same event.
    return isStop
      ? { addressNormalized, kind, occurredAt: loadedAt, timeUnreadable: true }
      : { reason: 'timestamp_not_usable' };
  // A stop takes effect from now whatever its date. A contact in the future
  // would put the address at the back of the line for no reason.
  if (kind === 'contacted' && occurredAt.getTime() > now.getTime())
    return { reason: 'contacted_in_the_future' };
  return { addressNormalized, kind, occurredAt: occurredAt.toISOString() };
}

/**
 * The one address in a field, or null when it holds two different ones.
 *
 * `Name <address>` is how mail programs write an address.
 */
function readAddress(value: string): string | null {
  const text = value.toLowerCase();
  const mentioned = text
    .split(/[\s<>(),;"]+/)
    .filter((word) => word.includes('@'))
    .map((word) => word.replace(/^'+|'+$/g, ''));
  if (new Set(mentioned).size > 1) return null;
  return (/^[^<>]*<([^<>]*)>$/.exec(text)?.[1] ?? text).trim();
}

/** A date alone means midnight UTC. A time has to say which zone it is in. */
function readTimestamp(value: string): Date | null {
  if (
    !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/i.test(
      value,
    )
  )
    return null;
  const date = new Date(value.replace(' ', 'T'));
  if (Number.isNaN(date.getTime())) return null;
  // `new Date` rolls an impossible day into the next month.
  const day = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  return day.toISOString().slice(0, 10) === value.slice(0, 10) ? date : null;
}

async function* readCsv(filePath: string): AsyncGenerator<ReportRow> {
  for await (const row of readDelimited(createReadStream(filePath), COLUMNS, 'the report'))
    yield {
      values: row.values,
      hides:
        row.multiline.length > 0
          ? 'line_break_in_a_value'
          : row.surplus
            ? 'more_values_than_columns'
            : null,
    };
}

async function* readNdjson(filePath: string): AsyncGenerator<ReportRow> {
  const lines = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    try {
      const value: unknown = JSON.parse(line);
      yield {
        values:
          typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null,
        hides: null,
      };
    } catch {
      yield { values: null, hides: null };
    }
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}
