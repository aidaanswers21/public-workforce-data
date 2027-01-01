import { createHash } from 'node:crypto';
import {
  INCONCLUSIVE_VALIDATION_STATUSES,
  SENDABLE_EXPORT_COLUMNS,
  SENDABLE_VALIDATION_STATUSES,
  SuppressionIndex,
  csvRow,
  isSendableValidationStatus,
  nowTimestamp,
  selectSendableRows,
  type Clock,
  type SendableSelection,
  type SendablePersonRow,
  type SendableValidationStatus,
} from '@public-workforce/core';
import type {
  EmailClassification,
  EmailValidationStatus,
  Timestamp,
  Uuid,
} from '@public-workforce/shared-types';
import type { SqlClient } from '../client.js';
import { ComplianceRepository } from './compliance.js';
import { ExportPurposeRepository } from './export-purposes.js';
import {
  SUPPRESSED_SUBTREES_CTE,
  SUPPRESSION_FILTER,
  addressSuppressionFilter,
} from './queries.js';

const PAGE_SIZE = 5_000;
const FIRST_UUID = '00000000-0000-0000-0000-000000000000';

export interface SendableExportInput {
  stateCode: string;
  /** An approved export purpose. The same gate as every other export. */
  purpose: string;
  requestedBy: string;
  limit?: number;
  /** Leave out anyone contacted within this many days. */
  minRestDays?: number;
  organizationId?: Uuid;
  /** Narrows the sendable statuses. Anything outside them is refused. */
  statuses?: readonly string[];
  /** Recorded on the export row, so the file it produced can be found. */
  filePath?: string;
}

export interface SendableExportResult {
  exportId: Uuid;
  rowCount: number;
  suppressedCount: number;
  checksum: string;
  byReason: Record<string, number>;
  neverContacted: number;
  pages: number;
}

/** Where the last page ended. Contact times stay text so no precision is lost. */
type Cursor =
  | { phase: 'never_contacted'; emailAddressId: Uuid }
  | { phase: 'rested'; lastContactedAt: string; addressNormalized: string };

const FIRST_RESTED: Cursor = {
  phase: 'rested',
  lastContactedAt: '-infinity',
  addressNormalized: '',
};

interface PageRow extends Omit<SendablePersonRow, 'organizationAncestorIds' | 'geographicAreaIds'> {
  geographicAreaId: Uuid | null;
}

/**
 * The people of one state who may be contacted, longest rested first.
 *
 * Suppression runs twice, as on every export: the SQL page applies the same
 * filter text as `QueryRepository`, and every row is checked again in memory
 * against opt-outs read after the page was. Both are needed before a row is
 * written. Nothing here sends anything.
 */
export class SendableExportRepository {
  private readonly compliance: ComplianceRepository;

  constructor(
    private readonly client: SqlClient,
    private readonly clock: Clock = () => new Date(),
    private readonly pageSize: number = PAGE_SIZE,
  ) {
    this.compliance = new ComplianceRepository(client);
  }

  async stream(
    input: SendableExportInput,
    write: (chunk: string) => Promise<void>,
  ): Promise<SendableExportResult> {
    const stateCode = input.stateCode.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(stateCode)) throw new Error('a two letter state code is required');
    const statuses = sendableStatuses(input.statuses);
    if (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1))
      throw new Error('the row limit must be a whole number above zero');
    if (
      input.minRestDays !== undefined &&
      (!Number.isInteger(input.minRestDays) || input.minRestDays < 0)
    )
      throw new Error('the minimum rest must be a whole number of days');
    if ((await new ExportPurposeRepository(this.client).findActive(input.purpose)) === null)
      throw new Error(`export purpose "${input.purpose}" is not active and approved`);

    const startedAt = nowTimestamp(this.clock);
    const filters = {
      kind: 'sendable_people',
      stateCode,
      statuses,
      limit: input.limit ?? null,
      minRestDays: input.minRestDays ?? null,
      organizationId: input.organizationId ?? null,
      snapshotAt: startedAt,
    };
    const created = await this.client.query<{ id: Uuid }>(
      `insert into exports (name, requested_by, purpose, filters, status, file_path)
       values ($1,$2,$3,$4,'building',$5) returning id`,
      [
        `Sendable people in ${stateCode}`,
        input.requestedBy,
        input.purpose,
        JSON.stringify(filters),
        input.filePath ?? null,
      ],
    );
    const exportId = created.rows[0]?.id;
    if (exportId === undefined) throw new Error('exports: insert returned no id');

    try {
      const result = await this.writePages(exportId, { ...input, stateCode, statuses }, write);
      const checkedAt = nowTimestamp(this.clock);
      await this.client.query(
        `update exports set status = 'completed', row_count = $2, suppressed_count = $3,
                checksum = $4, suppression_checked_at = $5, completed_at = $5
         where id = $1`,
        [exportId, result.rowCount, result.suppressedCount, result.checksum, checkedAt],
      );
      await this.compliance.appendAudit({
        actor: input.requestedBy,
        action: 'export.completed',
        entityType: 'export',
        entityId: exportId,
        payload: {
          purpose: input.purpose,
          filters,
          rowCount: result.rowCount,
          suppressedCount: result.suppressedCount,
          checksum: result.checksum,
        },
      });
      return { exportId, ...result };
    } catch (error) {
      await this.client.query(`update exports set status = 'failed' where id = $1`, [exportId]);
      await this.compliance.appendAudit({
        actor: input.requestedBy,
        action: 'export.failed',
        entityType: 'export',
        entityId: exportId,
        payload: { message: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private async writePages(
    exportId: Uuid,
    input: SendableExportInput & { statuses: readonly SendableValidationStatus[] },
    write: (chunk: string) => Promise<void>,
  ): Promise<Omit<SendableExportResult, 'exportId'>> {
    const hash = createHash('sha256');
    const emit = async (chunk: string): Promise<void> => {
      hash.update(chunk);
      await write(chunk);
    };
    await emit(`${csvRow(SENDABLE_EXPORT_COLUMNS.map((column) => column.header))}\r\n`);

    const limit = input.limit ?? Number.POSITIVE_INFINITY;
    const written = new Set<string>();
    const ancestors = new Map<Uuid, readonly Uuid[]>();
    const areas = new Map<Uuid, readonly Uuid[]>();
    const stateAreaIds = await this.stateAreaIds(input.stateCode);
    const byReason: Record<string, number> = {};
    let suppression: { version: string; index: SuppressionIndex } | null = null;
    let suppressedCount = 0;
    let neverContacted = 0;
    let pages = 0;
    let cursor: Cursor | null = { phase: 'never_contacted', emailAddressId: FIRST_UUID };

    while (cursor !== null && written.size < limit) {
      const candidates = await this.readCandidates(nowTimestamp(this.clock), input, cursor);
      const page = await this.readPage(
        nowTimestamp(this.clock),
        input,
        cursor.phase,
        candidates.emailAddressIds,
      );
      pages += 1;
      await this.loadAncestors(page, ancestors);
      await this.loadAreas(page, areas);
      suppression = await this.currentSuppression(suppression);

      const selection: SendableSelection = selectSendableRows({
        rows: page.map((row) => ({
          ...row,
          organizationAncestorIds: ancestors.get(row.organizationId) ?? [],
          geographicAreaIds: [
            ...stateAreaIds,
            ...(row.geographicAreaId === null ? [] : (areas.get(row.geographicAreaId) ?? [])),
          ],
        })),
        suppression: suppression.index,
        at: nowTimestamp(this.clock),
        purpose: input.purpose,
      });
      suppressedCount += selection.suppressedCount;

      const rows: SendableSelection['allowed'] = [];
      const firstPosition = written.size + 1;
      for (const entry of selection.allowed) {
        if (written.size >= limit) break;
        if (written.has(entry.row.addressNormalized)) continue;
        written.add(entry.row.addressNormalized);
        rows.push(entry);
        byReason[entry.reason] = (byReason[entry.reason] ?? 0) + 1;
        if (entry.row.lastContactedAt === null) neverContacted += 1;
      }
      if (rows.length > 0) {
        await this.recordAddresses(exportId, rows, firstPosition);
        await emit(
          rows
            .map(
              (entry) =>
                `${csvRow(SENDABLE_EXPORT_COLUMNS.map((column) => column.value(entry)))}\r\n`,
            )
            .join(''),
        );
      }

      cursor = candidates.next;
    }
    return {
      rowCount: written.size,
      suppressedCount,
      checksum: hash.digest('hex'),
      byReason,
      neverContacted,
      pages,
    };
  }

  /**
   * The next addresses to look at, in order, and where to continue.
   *
   * Each half walks one index and looks at nothing else. Everything that needs
   * a join, suppression included, is decided in `readPage` for these addresses
   * only, so a page costs the same whatever the size of the store.
   */
  private async readCandidates(
    at: Timestamp,
    input: SendableExportInput & { statuses: readonly SendableValidationStatus[] },
    cursor: Cursor,
  ): Promise<{ emailAddressIds: Uuid[]; next: Cursor | null }> {
    if (cursor.phase === 'never_contacted') {
      const result = await this.client.query<{ id: Uuid }>(
        `select id from email_addresses
         where id > $1::uuid and status = 'active'
           and classification in ('published', 'decoded_published')
           and validation_status::text = any($2::text[])
         order by id limit $3`,
        [cursor.emailAddressId, [...input.statuses], this.pageSize],
      );
      const last = result.rows.at(-1)?.id;
      return {
        emailAddressIds: result.rows.map((row) => row.id),
        next:
          result.rows.length < this.pageSize || last === undefined
            ? FIRST_RESTED
            : { phase: 'never_contacted', emailAddressId: last },
      };
    }
    const result = await this.client.query<{
      address_normalized: string;
      last_contacted_at: string;
      ids: Uuid[] | null;
    }>(
      `with rested as materialized (
         select address_normalized, last_contacted_at
         from address_contact_rollups
         where (last_contacted_at, address_normalized) > ($1::timestamptz, $2::text)
           and ($3::int is null
                or last_contacted_at <= $4::timestamptz - make_interval(days => $3::int))
         order by last_contacted_at, address_normalized
         limit $5
       )
       select rested.address_normalized, rested.last_contacted_at::text as last_contacted_at,
              (select array_agg(ea.id order by ea.id) from email_addresses ea
               where ea.address_normalized = rested.address_normalized) as ids
       from rested order by rested.last_contacted_at, rested.address_normalized`,
      [
        cursor.lastContactedAt,
        cursor.addressNormalized,
        input.minRestDays ?? null,
        at,
        this.pageSize,
      ],
    );
    const last = result.rows.at(-1);
    return {
      emailAddressIds: result.rows.flatMap((row) => row.ids ?? []),
      next:
        result.rows.length < this.pageSize || last === undefined
          ? null
          : {
              phase: 'rested',
              lastContactedAt: last.last_contacted_at,
              addressNormalized: last.address_normalized,
            },
    };
  }

  /**
   * Those of the candidates that are sendable and that SQL suppression passes.
   *
   * A person's state is where they work when that is recorded. Otherwise it is
   * their employer's, but only when every location the employer has is in one
   * state: nothing here guesses which office somebody sits in.
   */
  private async readPage(
    at: Timestamp,
    input: SendableExportInput & { statuses: readonly SendableValidationStatus[] },
    phase: Cursor['phase'],
    emailAddressIds: readonly Uuid[],
  ): Promise<PageRow[]> {
    if (emailAddressIds.length === 0) return [];
    const inconclusive = input.statuses.filter((status) =>
      (INCONCLUSIVE_VALIDATION_STATUSES as readonly string[]).includes(status),
    );
    const result = await this.client.query<Record<string, unknown>>(
      `with recursive ${SUPPRESSED_SUBTREES_CTE},
       candidate as materialized (
         select wanted.place, ea.id as email_address_id, ea.person_id, emp.id as assignment_id,
                ea.address, ea.address_normalized, ea.domain, ea.classification,
                ea.validation_status, ea.source_document_id as email_source_document_id,
                p.first_name, p.last_name,
                emp.title_published, emp.organization_id, emp.organizational_unit_id,
                emp.source_document_id as assignment_source_document_id,
                org.name as organization_name, org.jurisdiction_id, org.government_level_code,
                verdict.id is not null as domain_blocks_verification,
                loc.geographic_area_id, loc.state_code, rollup.last_contacted_at
         from unnest($3::uuid[]) with ordinality as wanted(id, place)
         join email_addresses ea on ea.id = wanted.id
         join people p on p.id = ea.person_id and p.status = 'active'
         join employment_assignments emp
           on emp.id = ea.employment_assignment_id and emp.person_id = p.id
          and emp.assignment_status = 'active'
         join organizations org on org.id = emp.organization_id and org.status = 'active'
         left join address_contact_rollups rollup
           on rollup.address_normalized = ea.address_normalized
         left join email_domain_verdicts verdict
           on verdict.domain = ea.domain and verdict.verdict = 'verification_blocked'
          and verdict.revoked_at is null
         left join organization_locations duty on duty.id = emp.duty_location_id
         left join geographic_areas duty_area on duty_area.id = duty.geographic_area_id
         left join lateral (
           select case when count(distinct coalesce(place.state_code, area.state_code)) = 1
                       then max(coalesce(place.state_code, area.state_code)) end as state_code,
                  (array_agg(place.geographic_area_id order by place.is_primary desc, place.id))[1]
                    as geographic_area_id
           from organization_locations place
           left join geographic_areas area on area.id = place.geographic_area_id
           where place.organization_id = emp.organization_id
         ) employer on true
         cross join lateral (
           select coalesce(duty.state_code, duty_area.state_code, employer.state_code)::text
                    as state_code,
                  coalesce(duty.geographic_area_id, employer.geographic_area_id)
                    as geographic_area_id
         ) loc
         where ea.status = 'active'
           and ea.classification in ('published', 'decoded_published')
           and ((ea.validation_status = 'valid' and $4::boolean)
                or (verdict.id is not null and ea.validation_status::text = any($5::text[])))
           and loc.state_code = $6
           and ($7::uuid is null or emp.organization_id = $7::uuid)
           and (rollup.address_normalized is null) = $8::boolean
           and ${SUPPRESSION_FILTER}
           and ${addressSuppressionFilter('ea.address_normalized', 'ea.domain')}
           and not exists (
             select 1 from active_suppressions held
             where held.scope = 'source' and held.source_document_id = ea.source_document_id
           )
       ),
       -- One mailbox, one owner: somebody else recorded at this address who
       -- asked to be left alone, or an office using it, rules it out below.
       holders as materialized (
         select candidate.email_address_id,
                array_agg(distinct other.person_id) filter (where other.person_id is not null)
                  as person_ids,
                bool_or(other.classification = 'general_inbox') as is_office,
                bool_or(other.person_id in (
                  select person_id from active_suppressions
                  where scope = 'person' and person_id is not null
                )) as is_suppressed
         from candidate
         join email_addresses other on other.address_normalized = candidate.address_normalized
         group by candidate.email_address_id
       )
       select candidate.*, unit.name as unit_name, holders.person_ids as holder_ids,
              coalesce(
                (select observed.value_normalized from source_observations observed
                 where observed.entity_type = 'person' and observed.entity_id = candidate.person_id
                   and observed.field = 'source_page_url'
                 order by observed.observed_at desc, observed.id desc limit 1),
                case when document.url like 'http%' then document.url end
              ) as source_page_url
       from candidate
       join holders on holders.email_address_id = candidate.email_address_id
       left join organizational_units unit on unit.id = candidate.organizational_unit_id
       join source_documents document on document.id = candidate.email_source_document_id
       where not holders.is_office and holders.is_suppressed is not true
       order by candidate.place`,
      [
        at,
        input.purpose,
        [...emailAddressIds],
        input.statuses.includes('valid'),
        inconclusive,
        input.stateCode,
        input.organizationId ?? null,
        phase === 'never_contacted',
      ],
    );
    return result.rows.map(toPageRow);
  }

  /** Every area above the state itself as well, so a suppressed region covers it. */
  private async stateAreaIds(stateCode: string): Promise<Uuid[]> {
    const result = await this.client.query<{ id: Uuid }>(
      `with recursive above as (
         select id, parent_area_id from geographic_areas
         where state_code = $1 and area_type_code = 'state'
         union
         select parent.id, parent.parent_area_id
         from above join geographic_areas parent on parent.id = above.parent_area_id
       )
       select id from above`,
      [stateCode],
    );
    return result.rows.map((row) => row.id);
  }

  /** Walks up from the page's organizations only, never over the whole tree. */
  private async loadAncestors(
    page: readonly PageRow[],
    known: Map<Uuid, readonly Uuid[]>,
  ): Promise<void> {
    const wanted = [...new Set(page.map((row) => row.organizationId))].filter(
      (id) => !known.has(id),
    );
    if (wanted.length === 0) return;
    const result = await this.client.query<{ organization_id: Uuid; ancestor_id: Uuid }>(
      `with recursive above as (
         select id as organization_id, id as ancestor_id from unnest($1::uuid[]) as seed(id)
         union
         select above.organization_id, edge.parent_organization_id
         from above
         join organization_relationships edge on edge.child_organization_id = above.ancestor_id
         join relationship_types kind
           on kind.code = edge.relationship_type_code and kind.implies_subtree
         where edge.effective_from <= current_date
           and (edge.effective_to is null or edge.effective_to >= current_date)
       )
       select organization_id, ancestor_id from above where ancestor_id <> organization_id`,
      [wanted],
    );
    group(wanted, known, result.rows, 'organization_id', 'ancestor_id');
  }

  private async loadAreas(
    page: readonly PageRow[],
    known: Map<Uuid, readonly Uuid[]>,
  ): Promise<void> {
    const wanted = [
      ...new Set(page.map((row) => row.geographicAreaId).filter((id): id is Uuid => id !== null)),
    ].filter((id) => !known.has(id));
    if (wanted.length === 0) return;
    const result = await this.client.query<{ area_id: Uuid; ancestor_id: Uuid }>(
      `with recursive above as (
         select id as area_id, id as ancestor_id from unnest($1::uuid[]) as seed(id)
         union
         select above.area_id, area.parent_area_id
         from above join geographic_areas area on area.id = above.ancestor_id
         where area.parent_area_id is not null
       )
       select area_id, ancestor_id from above`,
      [wanted],
    );
    group(wanted, known, result.rows, 'area_id', 'ancestor_id');
  }

  /**
   * The opt-outs in force now, reread only when there are different ones.
   *
   * Entries are never deleted and are revoked at most once, so an unchanged
   * total and unchanged active count mean an unchanged set.
   */
  private async currentSuppression(
    held: { version: string; index: SuppressionIndex } | null,
  ): Promise<{ version: string; index: SuppressionIndex }> {
    const counted = await this.client.query<{ version: string }>(
      `select count(*) || ':' || count(*) filter (where revoked_at is null) as version
       from suppression_entries`,
    );
    const version = counted.rows[0]?.version ?? '';
    if (held !== null && held.version === version) return held;
    return {
      version,
      index: SuppressionIndex.fromEntries(await this.compliance.loadActiveSuppressions()),
    };
  }

  private async recordAddresses(
    exportId: Uuid,
    rows: SendableSelection['allowed'],
    firstPosition: number,
  ): Promise<void> {
    await this.client.query(
      `insert into export_addresses (
         export_id, address_normalized, position, email_address_id, validation_status,
         sendable_reason, source_document_id
       )
       select $1, r.address, r.position, r.email_address_id,
              r.validation_status::email_validation_status, r.reason, r.source_document_id
       from unnest($2::text[], $3::int[], $4::uuid[], $5::text[], $6::text[], $7::uuid[])
         as r(address, position, email_address_id, validation_status, reason, source_document_id)`,
      [
        exportId,
        rows.map(({ row }) => row.addressNormalized),
        rows.map((_entry, index) => firstPosition + index),
        rows.map(({ row }) => row.emailAddressId),
        rows.map(({ row }) => row.validationStatus),
        rows.map(({ reason }) => reason),
        rows.map(({ row }) => row.emailSourceDocumentId),
      ],
    );
  }
}

function sendableStatuses(
  requested: readonly string[] | undefined,
): readonly SendableValidationStatus[] {
  if (requested === undefined) return SENDABLE_VALIDATION_STATUSES;
  if (requested.length === 0) throw new Error('at least one verification status is required');
  const refused = requested.filter((status) => !isSendableValidationStatus(status));
  if (refused.length > 0)
    throw new Error(
      `never sendable: ${refused.join(', ')}. Choose from ${SENDABLE_VALIDATION_STATUSES.join(', ')}`,
    );
  return SENDABLE_VALIDATION_STATUSES.filter((status) => requested.includes(status));
}

function group<K extends string, V extends string>(
  wanted: readonly Uuid[],
  known: Map<Uuid, readonly Uuid[]>,
  rows: readonly Record<K | V, Uuid>[],
  key: K,
  value: V,
): void {
  const found = new Map<Uuid, Uuid[]>(wanted.map((id) => [id, []]));
  for (const row of rows) found.get(row[key])?.push(row[value]);
  for (const [id, values] of found) known.set(id, values);
}

function toPageRow(row: Record<string, unknown>): PageRow {
  const text = (key: string): string => row[key] as string;
  const optional = (key: string): string | null => (row[key] as string | null) ?? null;
  const contacted = row['last_contacted_at'] as string | Date | null;
  return {
    emailAddressId: text('email_address_id'),
    personId: text('person_id'),
    address: text('address'),
    addressNormalized: text('address_normalized'),
    domain: text('domain'),
    classification: row['classification'] as EmailClassification,
    validationStatus: row['validation_status'] as EmailValidationStatus,
    domainBlocksVerification: row['domain_blocks_verification'] === true,
    firstName: optional('first_name'),
    lastName: optional('last_name'),
    titlePublished: optional('title_published'),
    organizationName: text('organization_name'),
    unitName: optional('unit_name'),
    stateCode: text('state_code'),
    lastContactedAt: contacted === null ? null : new Date(contacted).toISOString(),
    sourcePageUrl: optional('source_page_url'),
    organizationId: text('organization_id'),
    jurisdictionId: optional('jurisdiction_id'),
    governmentLevelCode: optional('government_level_code'),
    geographicAreaId: optional('geographic_area_id'),
    sourceDocumentIds: [
      ...new Set([text('assignment_source_document_id'), text('email_source_document_id')]),
    ],
    emailSourceDocumentId: text('email_source_document_id'),
    addressHolderPersonIds: (row['holder_ids'] as Uuid[] | null) ?? [],
  };
}
