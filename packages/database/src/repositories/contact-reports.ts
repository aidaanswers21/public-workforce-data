import { hashObject } from '@public-workforce/core';
import type { ContactReportKind, Timestamp, Uuid } from '@public-workforce/shared-types';
import { runAtomically, type SqlClient } from '../client.js';
import { ComplianceRepository } from './compliance.js';

export interface ContactReport {
  addressNormalized: string;
  kind: ContactReportKind;
  occurredAt: Timestamp;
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

  /** A bounce or an opt-out. Each address is suppressed once per reason. */
  async recordStop(
    reports: readonly (ContactReport & { kind: 'bounced' | 'opted_out' })[],
    source: ContactReportSource,
  ): Promise<ReportOutcome> {
    if (reports.length === 0) return { recorded: 0, suppressed: 0 };
    return runAtomically(this.client, async (tx) => {
      const fresh = await insertReports(tx, reports, source);
      const compliance = new ComplianceRepository(tx);
      let suppressed = 0;
      for (const report of fresh) {
        const suppressionSource = report.kind === 'bounced' ? 'bounce' : 'opt_out_request';
        const held = await tx.query(
          `select 1 from suppression_entries
           where scope = 'email' and value = $1 and source = $2
             and revoked_at is null and expires_at is null and effective_at <= now()`,
          [report.addressNormalized, suppressionSource],
        );
        if (held.rows.length > 0) continue;
        await compliance.addSuppression({
          scope: 'email',
          value: report.addressNormalized,
          reason:
            report.kind === 'bounced'
              ? `mail to this address bounced, reported by ${source.reportedBy}`
              : `asked not to be contacted, reported by ${source.reportedBy}`,
          source: suppressionSource,
          createdBy: source.recordedBy,
        });
        suppressed += 1;
      }
      return { recorded: fresh.length, suppressed };
    });
  }

  /**
   * A complaint, through the same intake as every other complaint.
   *
   * `recordComplaint` commits on its own and reports a failed suppression
   * instead of throwing, so the report row is only written once the opt-out
   * exists. Until then, loading the file again retries it.
   */
  async recordComplaint(
    report: ContactReport,
    source: ContactReportSource,
  ): Promise<ReportOutcome & { failed: boolean; needsReview: boolean }> {
    const known = await this.client.query(
      `select 1 from contact_reports
       where address_normalized = $1 and kind = 'complained' and occurred_at = $2`,
      [report.addressNormalized, report.occurredAt],
    );
    if (known.rows.length > 0)
      return { recorded: 0, suppressed: 0, failed: false, needsReview: false };
    const complaint = await this.compliance.recordComplaint({
      idempotencyKey: `contact-report:${hashObject({
        address: report.addressNormalized,
        occurredAt: report.occurredAt,
      })}`,
      channel: 'email',
      contactType: 'email',
      contactValue: report.addressNormalized,
      reason: `complaint about contact, reported by ${source.reportedBy}`,
      receivedAt: report.occurredAt,
      createdBy: source.recordedBy,
    });
    if (complaint.suppressionEntryId === null)
      return { recorded: 0, suppressed: 0, failed: true, needsReview: true };
    const fresh = await insertReports(this.client, [report], source);
    return {
      recorded: fresh.length,
      suppressed: 1,
      failed: false,
      needsReview: complaint.resolution === 'needs_review',
    };
  }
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
