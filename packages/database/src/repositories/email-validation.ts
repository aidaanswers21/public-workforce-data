import { SENDABLE_VALIDATION_STATUSES } from '@public-workforce/core';
import type { EmailValidationStatus, Timestamp, Uuid } from '@public-workforce/shared-types';
import type { SqlClient } from '../client.js';

export interface AddressValidationInput {
  emailAddressId: Uuid;
  /** Who answered: a provider key, or the text that marks a supplied file. */
  provider: string;
  /** Identifies the answer. The same provider and id are recorded once per address. */
  providerRequestId: string | null;
  status: EmailValidationStatus;
  subStatus?: string | null;
  raw: Readonly<Record<string, unknown>>;
  validatedAt: Timestamp;
  /** From a row that was not stored. Recorded beside the result of a stored row. */
  fromRowSetAside?: boolean;
}

/** `sendabilityRank` in SQL. The list is a constant of this platform, never input. */
export function sendabilityRankSql(status: string): string {
  const order = SENDABLE_VALIDATION_STATUSES.map((value) => `'${value}'`).join(', ');
  return `coalesce(array_position(array[${order}], ${status}::text), ${SENDABLE_VALIDATION_STATUSES.length + 1})`;
}

/** A result from a row that was not stored says so here, in `raw`. */
const FROM_STORED_ROW = `result.raw->'rowSetAside' is null`;

/**
 * What is known about each mailbox over every row that holds it: one line per
 * address with its `status`, and `kept_at`, the date of its newest result from a
 * row that was stored.
 *
 * Results are kept per employer, but there is one mailbox. The newest result
 * from a stored row is the answer. Results from rows set aside on or after that
 * date can only make it worse, so the least sendable of them all stands. A row
 * nobody has checked says nothing. `where` picks the addresses, as `other`.
 */
export function newestStatusSql(where: string, options: { storedRowsOnly?: boolean } = {}): string {
  return `select known.address_normalized, known.domain, known.is_active, known.kept_at,
      (array_agg(known.status order by ${sendabilityRankSql('known.status')} desc))[1] as status
    from (
      select other.address_normalized, other.domain,
             bool_or(other.status = 'active') over mailbox as is_active,
             case when result.id is null or result.id = other.latest_validation_result_id
                  then other.validation_status else result.status end as status,
             coalesce(result.validated_at, '-infinity') as validated_at,
             max(coalesce(result.validated_at, '-infinity'))
               filter (where ${FROM_STORED_ROW}) over mailbox as kept_at
      from email_addresses other
      left join email_validation_results result on result.email_address_id = other.id
      where (${where})
        and (result.id is not null or other.validation_status <> 'unvalidated')
        ${options.storedRowsOnly === true ? `and ${FROM_STORED_ROW}` : ''}
      window mailbox as (partition by other.address_normalized)
    ) known
    where known.kept_at is null or known.validated_at >= known.kept_at
    group by known.address_normalized, known.domain, known.is_active, known.kept_at`;
}

/**
 * Verification results for addresses a source published.
 *
 * Results are history and only ever added. The status on the address is the
 * newest result by the date the check was run, so loading an old file late
 * cannot replace a newer answer. Of two results with one date the less sendable
 * stands, because nothing says which was later.
 */
export class EmailValidationRepository {
  constructor(private readonly client: SqlClient) {}

  /** One result per address per call. Returns how many were new. */
  async recordForAddresses(results: readonly AddressValidationInput[]): Promise<number> {
    if (results.length === 0) return 0;
    const inserted = await this.client.query<{ n: number }>(
      `with incoming as (
         select * from jsonb_to_recordset($1::jsonb) as r(
           email_address_id uuid, provider text, provider_request_id text,
           status email_validation_status, sub_status text, raw jsonb, validated_at timestamptz
         )
       ), inserted as (
         insert into email_validation_results (
           email_address_id, provider, provider_request_id, status, sub_status, raw, validated_at
         )
         select i.email_address_id, i.provider, i.provider_request_id, i.status, i.sub_status,
                i.raw, i.validated_at
         from incoming i
         where not exists (
           select 1 from email_validation_results known
           where known.email_address_id = i.email_address_id
             and known.provider = i.provider
             and known.provider_request_id = i.provider_request_id
             and (known.raw->'rowSetAside' is null) = (i.raw->'rowSetAside' is null)
         )
         returning id, email_address_id, status, validated_at
       ), updated as (
         update email_addresses address set
           validation_status = inserted.status,
           latest_validation_result_id = inserted.id
         from inserted
         where address.id = inserted.email_address_id
           and not exists (
             select 1 from email_validation_results newer
             where newer.id = address.latest_validation_result_id
               and ((newer.validated_at > inserted.validated_at
                     and (newer.raw->'rowSetAside' is null
                          or ${sendabilityRankSql('newer.status')}
                             >= ${sendabilityRankSql('inserted.status')}))
                    or (newer.validated_at = inserted.validated_at
                        and ${sendabilityRankSql('newer.status')}
                            > ${sendabilityRankSql('inserted.status')}))
           )
       )
       select count(*)::int as n from inserted`,
      [
        JSON.stringify(
          results.map((result) => ({
            email_address_id: result.emailAddressId,
            provider: result.provider,
            provider_request_id: result.providerRequestId,
            status: result.status,
            sub_status: result.subStatus ?? null,
            raw:
              result.fromRowSetAside === true ? { ...result.raw, rowSetAside: true } : result.raw,
            validated_at: result.validatedAt,
          })),
        ),
      ],
    );
    return Number(inserted.rows[0]?.n ?? 0);
  }
}
