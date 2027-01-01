import {
  DOMAIN_VERDICT_MIN_CHECKED_ADDRESSES,
  DOMAIN_VERDICT_MIN_INCONCLUSIVE_SHARE,
  INCONCLUSIVE_VALIDATION_STATUSES,
  hashObject,
  nowTimestamp,
  urlHash,
  type Clock,
} from '@public-workforce/core';
import type { EmailDomainVerdictBasis, Timestamp, Uuid } from '@public-workforce/shared-types';
import { runAtomically, type SqlClient } from '../client.js';
import { ComplianceRepository } from './compliance.js';
import { NEWEST_STATUS } from './email-validation.js';
import { IngestionRepository } from './ingestion.js';

export interface EmailDomainVerdict {
  id: Uuid;
  domain: string;
  basis: EmailDomainVerdictBasis;
  checkedAddressCount: number | null;
  inconclusiveAddressCount: number | null;
  reason: string;
  recordedBy: string;
  recordedAt: Timestamp;
}

export interface DomainVerdictRun {
  recorded: { domain: string; checked: number; inconclusive: number }[];
  withdrawn: { domain: string; checked: number; inconclusive: number }[];
  /** Domains over the threshold that a person has already said no to. */
  heldByOperator: string[];
}

/**
 * Decides which mail domains refuse to answer an address check.
 *
 * Reads the status on each address and never writes one. Whether a verdict
 * makes an address usable is decided where the address is used, after
 * suppression, so a verdict cannot reach either.
 */
export class EmailDomainVerdictRepository {
  constructor(
    private readonly client: SqlClient,
    private readonly clock: Clock = () => new Date(),
  ) {}

  /**
   * Apply the rule to every domain, or to the ones named. An address counts once,
   * by its newest result at any employer.
   *
   * The rule withdraws its own verdict when newer results no longer support it.
   * It never touches an operator's verdict, and it never re-records a domain
   * whose last verdict an operator revoked: a person's no outlives the next
   * import.
   */
  async evaluate(input: {
    actor: string;
    domains?: readonly string[];
    /** The file the results came from. Omitted, the rule itself is the source. */
    sourceDocumentId?: Uuid;
  }): Promise<DomainVerdictRun> {
    return runAtomically(this.client, async (tx) => {
      await lockVerdicts(tx);
      const counted = await tx.query<{
        domain: string;
        checked: number;
        inconclusive: number;
        blocks: boolean;
        active_basis: EmailDomainVerdictBasis | null;
        last_revoked_basis: EmailDomainVerdictBasis | null;
      }>(
        `with standing as (
           select other.domain, ${NEWEST_STATUS} as status
           from email_addresses other
           left join email_validation_results result
             on result.id = other.latest_validation_result_id
           where $2::text[] is null or other.domain = any($2::text[])
           group by other.domain, other.address_normalized
           having bool_or(other.status = 'active')
         ), checked as (
           select domain, count(*)::int as checked,
                  (count(*) filter (where status::text = any($1::text[])))::int as inconclusive
           from standing
           where status not in ('unvalidated', 'error')
           group by domain
           having count(*) >= $3
         )
         select checked.*, inconclusive::numeric / checked >= $4::numeric as blocks,
                active.basis as active_basis, previous.revoked_basis as last_revoked_basis
         from checked
         left join email_domain_verdicts active
           on active.domain = checked.domain and active.verdict = 'verification_blocked'
          and active.revoked_at is null
         left join lateral (
           select revoked_basis from email_domain_verdicts past
           where past.domain = checked.domain and past.verdict = 'verification_blocked'
           order by past.recorded_at desc limit 1
         ) previous on true
         order by checked.domain`,
        [
          [...INCONCLUSIVE_VALIDATION_STATUSES],
          input.domains === undefined
            ? null
            : input.domains.map((domain) => domain.trim().toLowerCase()),
          DOMAIN_VERDICT_MIN_CHECKED_ADDRESSES,
          DOMAIN_VERDICT_MIN_INCONCLUSIVE_SHARE,
        ],
      );

      const run: DomainVerdictRun = { recorded: [], withdrawn: [], heldByOperator: [] };
      for (const row of counted.rows) {
        const entry = {
          domain: row.domain,
          checked: Number(row.checked),
          inconclusive: Number(row.inconclusive),
        };
        if (row.blocks && row.active_basis === null) {
          if (row.last_revoked_basis === 'operator') run.heldByOperator.push(row.domain);
          else run.recorded.push(entry);
        } else if (!row.blocks && row.active_basis === 'rule') run.withdrawn.push(entry);
      }
      if (run.recorded.length === 0 && run.withdrawn.length === 0) return run;

      const at = nowTimestamp(this.clock);
      const threshold = `${DOMAIN_VERDICT_MIN_INCONCLUSIVE_SHARE * 100} percent of at least ${DOMAIN_VERDICT_MIN_CHECKED_ADDRESSES} checked addresses`;
      if (run.withdrawn.length > 0)
        await tx.query(
          `update email_domain_verdicts verdict set
             revoked_at = $2, revoked_by = $3, revoked_basis = 'rule',
             revoked_reason = format(
               '%s of %s checked addresses are now inconclusive, under ${threshold}',
               r.inconclusive, r.checked
             )
           from jsonb_to_recordset($1::jsonb) as r(domain text, checked integer, inconclusive integer)
           where verdict.domain = r.domain and verdict.revoked_at is null
             and verdict.verdict = 'verification_blocked' and verdict.basis = 'rule'`,
          [JSON.stringify(run.withdrawn), at, input.actor],
        );
      if (run.recorded.length > 0) {
        const sourceDocumentId =
          input.sourceDocumentId ??
          (await recordDecisionSource(
            tx,
            'rule',
            {
              rule: 'email-domain-verification-blocked',
              minCheckedAddresses: DOMAIN_VERDICT_MIN_CHECKED_ADDRESSES,
              minInconclusiveShare: DOMAIN_VERDICT_MIN_INCONCLUSIVE_SHARE,
            },
            at,
          ));
        await tx.query(
          `insert into email_domain_verdicts (
             domain, basis, checked_address_count, inconclusive_address_count, reason,
             recorded_by, recorded_at, source_document_id
           )
           select r.domain, 'rule', r.checked, r.inconclusive,
                  format('%s of %s checked addresses are inconclusive, at or over ${threshold}',
                         r.inconclusive, r.checked),
                  $2, $3, $4
           from jsonb_to_recordset($1::jsonb) as r(domain text, checked integer, inconclusive integer)`,
          [JSON.stringify(run.recorded), input.actor, at, sourceDocumentId],
        );
      }
      await new ComplianceRepository(tx).appendAudit({
        actor: input.actor,
        action: 'email_domain_verdict.rule_applied',
        entityType: 'email_domain_verdict',
        entityId: null,
        payload: { recorded: run.recorded.length, withdrawn: run.withdrawn.length },
      });
      return run;
    });
  }

  /** A person's own verdict. Replaces nothing: an active one has to be revoked first. */
  async record(input: { domain: string; reason: string; actor: string }): Promise<Uuid> {
    const domain = normalizeDomain(input.domain);
    const reason = requireText(input.reason, 'a reason');
    const actor = requireText(input.actor, 'the operator');
    return runAtomically(this.client, async (tx) => {
      await lockVerdicts(tx);
      const active = await tx.query(
        `select 1 from email_domain_verdicts where domain = $1 and revoked_at is null`,
        [domain],
      );
      if (active.rows.length > 0) throw new Error(`${domain} already has a verdict in force`);
      const at = nowTimestamp(this.clock);
      const sourceDocumentId = await recordDecisionSource(
        tx,
        `operator:${domain}`,
        { domain, reason, actor, at },
        at,
      );
      const inserted = await tx.query<{ id: Uuid }>(
        `insert into email_domain_verdicts (
           domain, basis, reason, recorded_by, recorded_at, source_document_id
         ) values ($1,'operator',$2,$3,$4,$5) returning id`,
        [domain, reason, actor, at, sourceDocumentId],
      );
      const id = inserted.rows[0]?.id;
      if (id === undefined) throw new Error('email_domain_verdicts: insert returned no id');
      await new ComplianceRepository(tx).appendAudit({
        actorType: 'operator',
        actor,
        action: 'email_domain_verdict.recorded',
        entityType: 'email_domain_verdict',
        entityId: id,
        payload: { domain, reason },
      });
      return id;
    });
  }

  async revoke(input: { domain: string; reason: string; actor: string }): Promise<Uuid> {
    const domain = normalizeDomain(input.domain);
    const reason = requireText(input.reason, 'a reason');
    const actor = requireText(input.actor, 'the operator');
    return runAtomically(this.client, async (tx) => {
      await lockVerdicts(tx);
      const revoked = await tx.query<{ id: Uuid }>(
        `update email_domain_verdicts
         set revoked_at = $2, revoked_by = $3, revoked_reason = $4, revoked_basis = 'operator'
         where domain = $1 and revoked_at is null returning id`,
        [domain, nowTimestamp(this.clock), actor, reason],
      );
      const id = revoked.rows[0]?.id;
      if (id === undefined) throw new Error(`${domain} has no verdict in force`);
      await new ComplianceRepository(tx).appendAudit({
        actorType: 'operator',
        actor,
        action: 'email_domain_verdict.revoked',
        entityType: 'email_domain_verdict',
        entityId: id,
        payload: { domain, reason },
      });
      return id;
    });
  }

  async listActive(): Promise<EmailDomainVerdict[]> {
    const result = await this.client.query<Record<string, unknown>>(
      `select id, domain, basis, checked_address_count, inconclusive_address_count, reason,
              recorded_by, recorded_at
       from email_domain_verdicts where revoked_at is null order by domain`,
    );
    return result.rows.map((row) => ({
      id: row['id'] as Uuid,
      domain: row['domain'] as string,
      basis: row['basis'] as EmailDomainVerdictBasis,
      checkedAddressCount: row['checked_address_count'] as number | null,
      inconclusiveAddressCount: row['inconclusive_address_count'] as number | null,
      reason: row['reason'] as string,
      recordedBy: row['recorded_by'] as string,
      recordedAt: new Date(row['recorded_at'] as string | Date).toISOString(),
    }));
  }
}

async function lockVerdicts(client: SqlClient): Promise<void> {
  await client.query('select pg_advisory_xact_lock(734878942635191128)');
}

/** A decision made here is its own source: there is no page or file behind it. */
async function recordDecisionSource(
  client: SqlClient,
  key: string,
  content: Record<string, unknown>,
  at: Timestamp,
): Promise<Uuid> {
  const url = `urn:public-workforce:email-domain-verdict:${key}`;
  const source = await new IngestionRepository(client).recordSourceDocument({
    url,
    urlCanonical: url,
    urlHash: urlHash(url),
    domain: 'local.operator-decision',
    sourceTypeCode: 'manual_entry',
    httpStatus: null,
    contentHash: hashObject(content),
    contentType: null,
    storageKey: null,
    robotsAllowed: null,
    robotsPolicyNote: null,
    crawlRunId: null,
    retrievedAt: at,
  });
  return source.documentId;
}

function normalizeDomain(value: string): string {
  const domain = value.trim().toLowerCase().replace(/^@/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain))
    throw new Error(`"${value}" is not a mail domain`);
  return domain;
}

function requireText(value: string, what: string): string {
  const text = value.trim();
  if (text.length === 0) throw new Error(`${what} is required`);
  return text;
}
