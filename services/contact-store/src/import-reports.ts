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
import { parseDelimitedObjects } from './delimited.js';

const BATCH_SIZE = 2_000;
const COLUMNS = ['address', 'timestamp', 'kind'] as const;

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
      for (const report of batch) {
        const outcome = await reports.recordComplaint(report, source);
        if (outcome.failed) {
          summary.failedComplaints += 1;
          continue;
        }
        tally(kind, 1, outcome);
        if (outcome.needsReview) summary.complaintsToReview += 1;
      }
    } else {
      tally(
        kind,
        batch.length,
        await reports.recordStop(
          batch.map((report) => ({ ...report, kind })),
          source,
        ),
      );
    }
  };

  for await (const values of isNdjson ? readNdjson(input.filePath) : readCsv(input.filePath)) {
    summary.rows += 1;
    const outcome = readReport(values, now);
    if ('reason' in outcome) {
      summary.rejected += 1;
      summary.rejectedByReason[outcome.reason] =
        (summary.rejectedByReason[outcome.reason] ?? 0) + 1;
      await input.onReject?.({ row: summary.rows, reason: outcome.reason });
      continue;
    }
    waiting[outcome.kind].push(outcome);
    if (waiting[outcome.kind].length >= BATCH_SIZE) await flush(outcome.kind);
  }
  for (const kind of CONTACT_REPORT_KINDS) await flush(kind);

  if (summary.failedComplaints === 0)
    await new SuppliedFileRepository(client, clock).complete(file.id, {
      rows: summary.rows,
      recorded: summary.recorded,
      rejected: summary.rejected,
      rejectedByReason: summary.rejectedByReason,
    });
  return summary;
}

function readReport(
  values: Readonly<Record<string, unknown>> | null,
  now: Date,
): ContactReport | { reason: string } {
  if (values === null) return { reason: 'line_not_readable' };
  const text = (column: (typeof COLUMNS)[number]): string => {
    const value = values[column];
    return typeof value === 'string' ? value.trim() : '';
  };
  const addressNormalized = text('address').toLowerCase();
  if (!isSyntacticallyValidEmail(addressNormalized)) return { reason: 'address_not_usable' };
  const kind = CONTACT_REPORT_KINDS.find((known) => known === text('kind').toLowerCase());
  if (kind === undefined) return { reason: 'kind_not_known' };
  const occurredAt = readTimestamp(text('timestamp'));
  // A stop has to be honoured even when its date is wrong, and the opt-out
  // takes effect from now whatever the date. A contact in the future would
  // put the address at the back of the line for no reason.
  if (occurredAt === null) return { reason: `timestamp_not_usable${stopSuffix(kind)}` };
  if (kind === 'contacted' && occurredAt.getTime() > now.getTime())
    return { reason: 'contacted_in_the_future' };
  return { addressNormalized, kind, occurredAt: occurredAt.toISOString() };
}

/** Makes an opt-out that could not be read stand out in the summary. */
function stopSuffix(kind: ContactReportKind): string {
  return kind === 'contacted' ? '' : '_on_a_stop_request';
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

async function* readCsv(filePath: string): AsyncGenerator<Record<string, unknown>> {
  let first = true;
  for await (const values of parseDelimitedObjects(createReadStream(filePath))) {
    if (first) {
      const absent = COLUMNS.filter((column) => !(column in values));
      if (absent.length > 0) throw new Error(`the report has no ${absent.join(', ')} column`);
      first = false;
    }
    yield values;
  }
}

async function* readNdjson(filePath: string): AsyncGenerator<Record<string, unknown> | null> {
  const lines = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    try {
      const value: unknown = JSON.parse(line);
      yield typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
    } catch {
      yield null;
    }
  }
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Uint8Array);
  return hash.digest('hex');
}
