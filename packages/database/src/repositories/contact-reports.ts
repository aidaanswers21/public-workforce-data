import { hashObject, newUuid } from '@public-workforce/core';
import type { ContactReportKind, Timestamp, Uuid } from '@public-workforce/shared-types';
import { runAtomically, type SqlClient } from '../client.js';
import { ComplianceRepository, type ContactSuppression } from './compliance.js';

export interface ContactReport {
  addressNormalized: string;
  kind: ContactReportKind;
  occurredAt: Timestamp;
  /** `occurredAt` is then when the report was loaded. */
  timeUnreadable?: boolean;
}

export interface ContactReportSource {
  reportedBy: string;
  recordedBy: string;
  sourceDocumentId: Uuid;
}

export interface ReportOutcome {
  /** Reports not seen before. */
  recorded: number;
  /** Opt-outs written because of them. */
  suppressed: number;
}

/**
 * What the separate contacting system reported, one file at a time.
 *
 * `contacted` moves the date an address was last contacted. The other kinds
 * are requests or facts that must stop further contact, so they go through
 * `ComplianceRepository` and become ordinary suppression entries.
 */
export class ContactReportRepository {
  private readonly compliance: ComplianceRepository;

  constructor(private readonly client: SqlClient) {
    this.compliance = new ComplianceRepository(client);
  }

  /** Those of the addresses that anybody here holds, exactly as written. */
  async heldAddresses(addresses: readonly string[]): Promise<Set<string>> {
    const held = await this.client.query<{ address: string }>(
      `select distinct address_normalized as address from email_addresses
       where address_normalized = any($1::text[])`,
      [[...addresses]],
    );
    return new Set(held.rows.map((row) => row.address));
  }

  async recordContacted(
    reports: readonly ContactReport[],
    source: ContactReportSource,
  ): Promise<ReportOutcome> {
    if (reports.length === 0) return { recorded: 0, suppressed: 0 };
    return runAtomically(this.client, async (tx) => {
      const fresh = await insertReports(tx, reports, source);
      if (fresh.length === 0) return { recorded: 0, suppressed: 0 };
      await tx.query(
        `insert into address_contact_rollups (
           address_normalized, last_contacted_at, contact_count, source_document_id
         )
         select address_normalized, max(occurred_at), count(*)::int, $3
         from unnest($1::text[], $2::timestamptz[]) as r(address_normalized, occurred_at)
         group by address_normalized
         on conflict (address_normalized) do update set
           contact_count = address_contact_rollups.contact_count + excluded.contact_count,
           source_document_id = case
             when excluded.last_contacted_at > address_contact_rollups.last_contacted_at
             then excluded.source_document_id else address_contact_rollups.source_document_id end,
           last_contacted_at = greatest(
             address_contact_rollups.last_contacted_at, excluded.last_contacted_at
           )`,
        [
          fresh.map((report) => report.addressNormalized),
          fresh.map((report) => report.occurredAt),
          source.sourceDocumentId,
        ],
      );
      return { recorded: fresh.length, suppressed: 0 };
    });
  }

  /** Bounces and opt-outs. Each address is suppressed once per reason. */
  async recordStops(
    reports: readonly (ContactReport & { kind: 'bounced' | 'opted_out' })[],
    source: ContactReportSource,
  ): Promise<ReportOutcome> {
    if (reports.length === 0) return { recorded: 0, suppressed: 0 };
    return runAtomically(this.client, async (tx) => {
      const fresh = await insertReports(tx, reports, source);
      if (fresh.length === 0) return { recorded: 0, suppressed: 0 };
      const undated = new Set(
        reports.filter((report) => report.timeUnreadable === true).map(stopKey),
      );
      const held = await tx.query<{ value: string; source: string }>(
        `select distinct value, source from suppression_entries
         where scope = 'email' and value = any($1::text[])
           and source in ('bounce', 'opt_out_request')
           and revoked_at is null and expires_at is null and effective_at <= now()`,
        [fresh.map((report) => report.addressNormalized)],
      );
      const known = new Set(held.rows.map((row) => `${row.value}|${row.source}`));
      const entries: ContactSuppression[] = [];
      for (const report of fresh) {
        const suppressionSource = report.kind === 'bounced' ? 'bounce' : 'opt_out_request';
        const key = `${report.addressNormalized}|${suppressionSource}`;
        if (known.has(key)) continue;
        known.add(key);
        const what =
          report.kind === 'bounced' ? 'mail to this address bounced' : 'asked not to be contacted';
        entries.push({
          id: newUuid(),
          scope: 'email',
          value: report.addressNormalized,
          personId: null,
          reason: `${what}, reported by ${source.reportedBy}${undated.has(stopKey(report)) ? `; ${TIME_UNREADABLE}` : ''}`,
          source: suppressionSource,
          createdBy: source.recordedBy,
        });
      }
      await new ComplianceRepository(tx).addSuppressions(entries);
      return { recorded: fresh.length, suppressed: entries.length };
    });
  }

  /**
   * Complaints, through the same intake as every other complaint.
   *
   * The intake commits on its own and reports a failed suppression instead of
   * throwing, so a report row is only written once its opt-out exists. Until
   * then, loading the file again retries it.
   */
  async recordComplaints(
    reports: readonly ContactReport[],
    source: ContactReportSource,
  ): Promise<ReportOutcome & { failed: number; needsReview: number }> {
    const outcome = { recorded: 0, suppressed: 0, failed: 0, needsReview: 0 };
    if (reports.length === 0) return outcome;
    const keyOf = (report: Pick<ContactReport, 'addressNormalized' | 'occurredAt'>): string =>
      `${report.addressNormalized}|${new Date(report.occurredAt).toISOString()}`;
    const known = await this.client.query<{ address: string; occurred_at: string | Date }>(
      `select address_normalized as address, occurred_at from contact_reports
       where kind = 'complained' and address_normalized = any($1::text[])`,
      [reports.map((report) => report.addressNormalized)],
    );
    const seen = new Set(
      known.rows.map((row) =>
        keyOf({
          addressNormalized: row.address,
          occurredAt: new Date(row.occurred_at).toISOString(),
        }),
      ),
    );
    const fresh: ContactReport[] = [];
    for (const report of reports) {
      if (seen.has(keyOf(report))) continue;
      seen.add(keyOf(report));
      fresh.push(report);
    }
    const complaints = await this.compliance.recordEmailComplaints(
      fresh.map((report) => ({
        idempotencyKey: `contact-report:${hashObject({
          address: report.addressNormalized,
          occurredAt: report.occurredAt,
        })}`,
        channel: 'email',
        contactValue: report.addressNormalized,
        reason: `complaint about contact, reported by ${source.reportedBy}`,
        ...(report.timeUnreadable === true ? { notes: TIME_UNREADABLE } : {}),
        receivedAt: report.occurredAt,
        createdBy: source.recordedBy,
      })),
    );
    const honoured = fresh.filter((_report, index) => complaints[index]?.suppressionEntryId);
    for (const complaint of complaints) {
      if (complaint.suppressionEntryId === null) outcome.failed += 1;
      else if (complaint.resolution === 'needs_review') outcome.needsReview += 1;
    }
    outcome.suppressed = honoured.length;
    if (honoured.length > 0)
      outcome.recorded = (await insertReports(this.client, honoured, source)).length;
    return outcome;
  }
}

/** Kept with the opt-out, because the date beside it is not when it happened. */
const TIME_UNREADABLE =
  'the time in the report could not be read, so this is dated when the report was loaded';

function stopKey(report: ContactReport): string {
  return `${report.addressNormalized}|${report.kind}`;
}

async function insertReports(
  client: SqlClient,
  reports: readonly ContactReport[],
  source: ContactReportSource,
): Promise<ContactReport[]> {
  const result = await client.query<{
    address_normalized: string;
    kind: ContactReportKind;
    occurred_at: string | Date;
  }>(
    `insert into contact_reports (
       address_normalized, kind, occurred_at, reported_by, source_document_id
     )
     select r.address_normalized, r.kind::contact_report_kind, r.occurred_at, $4, $5
     from unnest($1::text[], $2::text[], $3::timestamptz[]) as r(address_normalized, kind, occurred_at)
     on conflict (address_normalized, kind, occurred_at) do nothing
     returning address_normalized, kind, occurred_at`,
    [
      reports.map((report) => report.addressNormalized),
      reports.map((report) => report.kind),
      reports.map((report) => report.occurredAt),
      source.reportedBy,
      source.sourceDocumentId,
    ],
  );
  return result.rows.map((row) => ({
    addressNormalized: row.address_normalized,
    kind: row.kind,
    occurredAt: new Date(row.occurred_at).toISOString(),
  }));
}
