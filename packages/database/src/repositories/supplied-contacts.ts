import type {
  EmailClassification,
  EmailValidationStatus,
  Timestamp,
  Uuid,
} from '@public-workforce/shared-types';
import type { SqlClient } from '../client.js';
import { newestStatusSql } from './email-validation.js';

/** An organization a supplied file could be talking about. */
export interface KnownOrganization {
  id: Uuid;
  name: string;
  nameNormalized: string;
  organizationTypeCode: string;
  sectorCode: string;
  governmentLevelCode: string | null;
  emailDomains: readonly string[];
  stateCodes: readonly string[];
}

export interface NewSuppliedOrganization {
  id: Uuid;
  name: string;
  nameNormalized: string;
  organizationTypeCode: string;
  sectorCode: string;
  governmentLevelCode: string | null;
  stateCode: string;
  emailDomain: string | null;
  /** Most frequent first. The first is recorded as the primary location. */
  cities: readonly string[];
  sourcePageUrl: string;
}

export interface SuppliedProvenance {
  sourceDocumentId: Uuid;
  sourceDocumentVersionId: Uuid;
  observedAt: Timestamp;
}

/** What is already stored for one address at one organization. */
export interface HeldAddress {
  emailAddressId: Uuid;
  organizationId: Uuid;
  addressNormalized: string;
  personId: Uuid | null;
  classification: EmailClassification;
  employmentAssignmentId: Uuid | null;
  /** The stored name of the person holding it. Null for an office. */
  personName: StoredName | null;
}

export interface StoredName {
  full: string;
  first: string | null;
  middle: string | null;
  last: string | null;
  suffix: string | null;
}

export interface HeldAssignment {
  id: Uuid;
  personId: Uuid;
  organizationId: Uuid;
  organizationalUnitId: Uuid | null;
  titleNormalized: string;
  isActive: boolean;
  lastSeenAt: Timestamp;
}

export interface PersonWrite {
  id: Uuid;
  identityKey: string;
  fullNamePublished: string;
  prefix: string | null;
  firstName: string | null;
  middleName: string | null;
  lastName: string | null;
  suffix: string | null;
}

export interface TitleWrite {
  titlePublished: string | null;
  titleNormalized: string;
  roleCategoryCode: string;
  jobFamilyCode: string;
  seniorityCode: string;
  specialty: string | null;
  normalizationMethod: string;
  normalizationRuleSource: string | null;
  taxonomyVersion: string;
  normalizationConfidence: number;
}

export interface AssignmentWrite {
  id: Uuid;
  personId: Uuid;
  organizationId: Uuid;
  organizationalUnitId: Uuid | null;
  title: TitleWrite;
}

/** A null `title` keeps the stored one: the later file said nothing about it. */
export interface AssignmentChange {
  id: Uuid;
  organizationalUnitId: Uuid | null;
  /** False when the unit is the one already stored and the file gave none. */
  unitGiven: boolean;
  title: TitleWrite | null;
  rowNumber: number;
}

export interface AddressWrite {
  id: Uuid;
  personId: Uuid | null;
  employmentAssignmentId: Uuid | null;
  organizationId: Uuid;
  addressPublished: string;
  addressNormalized: string;
  classification: EmailClassification;
}

export interface PhoneWrite {
  personId: Uuid;
  employmentAssignmentId: Uuid;
  organizationId: Uuid;
  value: string;
  valueNormalized: string;
  sourceValue: string;
}

export interface ObservationWrite {
  entityType: 'person' | 'email_address';
  entityId: Uuid;
  recordKey: string;
  field: 'source_page_url' | 'name_source';
  value: string;
  /** The value exactly as the file had it. */
  valueRaw: string;
  rowNumber: number;
}

export interface UnitWrite {
  organizationId: Uuid;
  name: string;
  nameNormalized: string;
  nameSourceValue: string;
}

/** Less than a page that published the value itself: somebody else read the page. */
const SUPPLIED_CONFIDENCE = 0.8;
const METHOD = 'file_import';

/**
 * Set-based reads and writes for a supplied contact file.
 *
 * Every method takes a batch and runs one statement, because a file holds
 * hundreds of thousands of people and a statement per person does not finish.
 * Deciding what to write belongs to the caller. This class never picks between
 * two people or two organizations.
 */
export class SuppliedContactRepository {
  constructor(private readonly client: SqlClient) {}

  /** One supplied file is written at a time, so two runs cannot create the same row twice. */
  async lock(): Promise<void> {
    await this.client.query('select pg_advisory_xact_lock(734878942635191127)');
  }

  async organizationsInStates(stateCodes: readonly string[]): Promise<KnownOrganization[]> {
    const result = await this.client.query<Record<string, unknown>>(
      `select org.id, org.name, org.name_normalized, org.organization_type_code, org.sector_code,
              org.government_level_code, org.email_domains,
              array_agg(distinct place.state_code::text) as state_codes
       from organizations org
       join (
         select loc.organization_id, coalesce(loc.state_code, area.state_code) as state_code
         from organization_locations loc
         left join geographic_areas area on area.id = loc.geographic_area_id
         union
         select held.id, area.state_code
         from organizations held
         join jurisdictions on jurisdictions.id = held.jurisdiction_id
         join geographic_areas area on area.id = jurisdictions.geographic_area_id
       ) place on place.organization_id = org.id
       where org.status = 'active' and place.state_code = any($1::text[])
       group by org.id`,
      [[...stateCodes]],
    );
    return result.rows.map((row) => ({
      id: row['id'] as Uuid,
      name: row['name'] as string,
      nameNormalized: row['name_normalized'] as string,
      organizationTypeCode: row['organization_type_code'] as string,
      sectorCode: row['sector_code'] as string,
      governmentLevelCode: (row['government_level_code'] as string | null) ?? null,
      emailDomains: (row['email_domains'] as string[]).map((domain) => domain.toLowerCase()),
      stateCodes: row['state_codes'] as string[],
    }));
  }

  async missingOrganizationTypes(codes: readonly string[]): Promise<string[]> {
    const result = await this.client.query<{ code: string }>(
      `select code from unnest($1::text[]) as wanted(code)
       where not exists (select 1 from organization_types known where known.code = wanted.code)`,
      [[...codes]],
    );
    return result.rows.map((row) => row.code);
  }

  /**
   * Organizations nobody here had heard of, each flagged for a person to check.
   *
   * No jurisdiction and no government level are recorded unless the label says
   * so, because the file does not state either.
   */
  async createOrganizations(
    organizations: readonly NewSuppliedOrganization[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (organizations.length === 0) return;
    const rows = JSON.stringify(
      organizations.map((organization) => ({
        id: organization.id,
        name: organization.name,
        name_normalized: organization.nameNormalized,
        type_code: organization.organizationTypeCode,
        sector_code: organization.sectorCode,
        level_code: organization.governmentLevelCode,
        state_code: organization.stateCode,
        email_domain: organization.emailDomain,
        cities: organization.cities.length === 0 ? [null] : organization.cities,
        page_url: organization.sourcePageUrl,
        fingerprint: `supplied:${organization.stateCode}:${organization.organizationTypeCode}:${organization.nameNormalized}`,
      })),
    );
    const shape = `jsonb_to_recordset($1::jsonb) as r(
      id uuid, name text, name_normalized text, type_code text, sector_code text, level_code text,
      state_code text, email_domain text, cities jsonb, page_url text, fingerprint text
    )`;
    await this.client.query(
      `insert into organizations (
         id, organization_type_code, government_level_code, sector_code, name, name_normalized,
         name_source_value, email_domains, identity_tier, identity_fingerprint,
         needs_identity_review, identity_review_reason, source_document_id,
         extraction_method_code, confidence, first_seen_at, last_seen_at
       )
       select r.id, r.type_code, r.level_code, r.sector_code, r.name, r.name_normalized, r.name,
              case when r.email_domain is null then '{}'::text[] else array[r.email_domain] end,
              'ambiguous', r.fingerprint, true,
              'created from a supplied contact file without an official identifier',
              $2, $3, $4, $5, $5
       from ${shape}`,
      [rows, provenance.sourceDocumentId, METHOD, SUPPLIED_CONFIDENCE, provenance.observedAt],
    );
    await this.client.query(
      `insert into organization_locations (
         organization_id, city, state_code, is_primary, source_document_id,
         extraction_method_code, confidence, first_seen_at, last_seen_at
       )
       select r.id, city.value, r.state_code, city.position = 1, $2, $3, $4, $5, $5
       from ${shape}
       cross join lateral jsonb_array_elements_text(r.cities) with ordinality as city(value, position)`,
      [rows, provenance.sourceDocumentId, METHOD, SUPPLIED_CONFIDENCE, provenance.observedAt],
    );
    await this.client.query(
      `insert into organization_identity_evidence (
         organization_id, evidence_type, evidence_value, evidence_value_normalized,
         source_document_id, first_seen_at, last_seen_at
       )
       select r.id, evidence.kind, evidence.value, evidence.normalized, $2, $3, $3
       from ${shape}
       cross join lateral (values
         ('name', r.name, r.name_normalized),
         ('source_url', r.page_url, r.page_url),
         ('identity_fingerprint', r.fingerprint, r.fingerprint)
       ) as evidence(kind, value, normalized)
       on conflict do nothing`,
      [rows, provenance.sourceDocumentId, provenance.observedAt],
    );
  }

  async heldAddresses(
    pairs: readonly { organizationId: Uuid; addressNormalized: string }[],
  ): Promise<HeldAddress[]> {
    const result = await this.client.query<Record<string, unknown>>(
      `select ea.id, ea.organization_id, ea.address_normalized, ea.person_id, ea.classification,
              ea.employment_assignment_id, p.full_name_published, p.first_name, p.middle_name,
              p.last_name, p.name_suffix
       from unnest($1::uuid[], $2::text[]) as wanted(organization_id, address_normalized)
       join email_addresses ea
         on ea.address_normalized = wanted.address_normalized
        and ea.organization_id = wanted.organization_id
       left join people p on p.id = ea.person_id`,
      [pairs.map((pair) => pair.organizationId), pairs.map((pair) => pair.addressNormalized)],
    );
    return result.rows.map((row) => ({
      emailAddressId: row['id'] as Uuid,
      organizationId: row['organization_id'] as Uuid,
      addressNormalized: row['address_normalized'] as string,
      personId: (row['person_id'] as Uuid | null) ?? null,
      classification: row['classification'] as EmailClassification,
      employmentAssignmentId: (row['employment_assignment_id'] as Uuid | null) ?? null,
      personName:
        row['person_id'] === null
          ? null
          : {
              full: row['full_name_published'] as string,
              first: row['first_name'] as string | null,
              middle: row['middle_name'] as string | null,
              last: row['last_name'] as string | null,
              suffix: row['name_suffix'] as string | null,
            },
    }));
  }

  /** Who holds each of these addresses, at any organization, and its newest result. */
  async addressStandings(addresses: readonly string[]): Promise<
    {
      addressNormalized: string;
      /** Null when nobody has checked it. */
      status: EmailValidationStatus | null;
      /** The date of its newest result from a stored row, if it has one. */
      keptAt: Timestamp | null;
      domainBlocksVerification: boolean;
      emailAddressIds: Uuid[];
    }[]
  > {
    if (addresses.length === 0) return [];
    const result = await this.client.query<{
      address_normalized: string;
      status: EmailValidationStatus | null;
      kept_at: string | null;
      blocks: boolean;
      ids: Uuid[];
    }>(
      `select holder.address_normalized, standing.status,
              to_char(nullif(standing.kept_at, '-infinity') at time zone 'UTC',
                      'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as kept_at,
              exists (
                select 1 from email_domain_verdicts verdict
                where verdict.domain = holder.domain and verdict.revoked_at is null
                  and verdict.verdict = 'verification_blocked'
              ) as blocks,
              holder.ids
       from (
         select address_normalized, domain, array_agg(id order by id) as ids
         from email_addresses where address_normalized = any($1::text[])
         group by address_normalized, domain
       ) holder
       left join (${newestStatusSql('other.address_normalized = any($1::text[])')}) standing
         on standing.address_normalized = holder.address_normalized`,
      [[...addresses]],
    );
    return result.rows.map((row) => ({
      addressNormalized: row.address_normalized,
      status: row.status,
      keptAt: row.kept_at,
      domainBlocksVerification: row.blocks,
      emailAddressIds: row.ids,
    }));
  }

  async peopleByIdentityKey(keys: readonly string[]): Promise<Map<string, Uuid>> {
    const result = await this.client.query<{ id: Uuid; identity_key: string }>(
      'select id, identity_key from people where identity_key = any($1::text[])',
      [[...keys]],
    );
    return new Map(result.rows.map((row) => [row.identity_key, row.id]));
  }

  /**
   * Assignments with no start date, which is the only kind this path writes.
   *
   * Ended ones are included: the same person, unit and title is one row
   * whatever its status, so coming back to a job has to find it.
   */
  async undatedAssignments(personIds: readonly Uuid[]): Promise<HeldAssignment[]> {
    if (personIds.length === 0) return [];
    const result = await this.client.query<Record<string, unknown>>(
      `select id, person_id, organization_id, organizational_unit_id, title_normalized, last_seen_at,
              assignment_status = 'active' as is_active
       from employment_assignments
       where person_id = any($1::uuid[]) and effective_from is null
       order by last_seen_at desc, id`,
      [[...personIds]],
    );
    return result.rows.map((row) => ({
      id: row['id'] as Uuid,
      personId: row['person_id'] as Uuid,
      organizationId: row['organization_id'] as Uuid,
      organizationalUnitId: (row['organizational_unit_id'] as Uuid | null) ?? null,
      titleNormalized: (row['title_normalized'] as string | null) ?? '',
      isActive: row['is_active'] === true,
      lastSeenAt: new Date(row['last_seen_at'] as string | Date).toISOString(),
    }));
  }

  /** Stored units among those asked for, and the keys of the ones that are not there. */
  async unitIds(
    units: readonly UnitWrite[],
  ): Promise<{ ids: Map<string, Uuid>; missing: string[] }> {
    if (units.length === 0) return { ids: new Map(), missing: [] };
    const found = await this.client.query<{
      id: Uuid;
      organization_id: Uuid;
      name_normalized: string;
    }>(
      `select unit.id, unit.organization_id, unit.name_normalized
       from unnest($1::uuid[], $2::text[]) as wanted(organization_id, name_normalized)
       join organizational_units unit
         on unit.organization_id = wanted.organization_id
        and unit.name_normalized = wanted.name_normalized and unit.parent_unit_id is null`,
      [units.map((unit) => unit.organizationId), units.map((unit) => unit.nameNormalized)],
    );
    const ids = new Map(
      found.rows.map((row) => [unitKey(row.organization_id, row.name_normalized), row.id]),
    );
    return {
      ids,
      missing: units
        .map((unit) => unitKey(unit.organizationId, unit.nameNormalized))
        .filter((key) => !ids.has(key)),
    };
  }

  /** As `unitIds`, after creating the missing ones. `missing` names what was created. */
  async ensureUnits(
    units: readonly UnitWrite[],
    provenance: SuppliedProvenance,
  ): Promise<{ ids: Map<string, Uuid>; missing: string[] }> {
    const held = await this.unitIds(units);
    if (held.missing.length === 0) return held;
    const missing = new Set(held.missing);
    await this.client.query(
      `insert into organizational_units (
         organization_id, name, name_normalized, name_source_value, source_document_id,
         extraction_method_code, confidence, first_seen_at, last_seen_at
       )
       select r.organization_id, r.name, r.name_normalized, r.name_source_value, $2, $3, $4, $5, $5
       from jsonb_to_recordset($1::jsonb) as r(
         organization_id uuid, name text, name_normalized text, name_source_value text
       )
       on conflict (organization_id, parent_unit_id, name_normalized) do nothing`,
      [
        JSON.stringify(
          units
            .filter((unit) => missing.has(unitKey(unit.organizationId, unit.nameNormalized)))
            .map((unit) => ({
              organization_id: unit.organizationId,
              name: unit.name,
              name_normalized: unit.nameNormalized,
              name_source_value: unit.nameSourceValue,
            })),
        ),
        provenance.sourceDocumentId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
    return { ids: (await this.unitIds(units)).ids, missing: held.missing };
  }

  async insertPeople(
    people: readonly PersonWrite[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (people.length === 0) return;
    await this.client.query(
      `insert into people (
         id, identity_key, full_name_published, name_prefix, first_name, middle_name, last_name,
         name_suffix, source_document_id, extraction_method_code, confidence, first_seen_at,
         last_seen_at
       )
       select r.id, r.identity_key, r.full_name, r.prefix, r.first_name, r.middle_name,
              r.last_name, r.suffix, $2, $3, $4, $5, $5
       from jsonb_to_recordset($1::jsonb) as r(
         id uuid, identity_key text, full_name text, prefix text, first_name text,
         middle_name text, last_name text, suffix text
       )`,
      [
        JSON.stringify(
          people.map((person) => ({
            id: person.id,
            identity_key: person.identityKey,
            full_name: person.fullNamePublished,
            prefix: person.prefix,
            first_name: person.firstName,
            middle_name: person.middleName,
            last_name: person.lastName,
            suffix: person.suffix,
          })),
        ),
        provenance.sourceDocumentId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
  }

  async insertAssignments(
    assignments: readonly AssignmentWrite[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (assignments.length === 0) return;
    await this.client.query(
      `insert into employment_assignments (
         id, person_id, organization_id, organizational_unit_id, title_published, title_normalized,
         role_category_code, job_family_code, seniority_code, specialty, normalization_method,
         normalization_rule_source, taxonomy_version, normalization_confidence, assignment_status,
         source_document_id, extraction_method_code, confidence, first_seen_at, last_seen_at
       )
       select r.id, r.person_id, r.organization_id, r.unit_id, r.title_published,
              r.title_normalized, r.role_category_code, r.job_family_code, r.seniority_code,
              r.specialty, r.normalization_method::normalization_method, r.rule_source,
              r.taxonomy_version, r.normalization_confidence, 'active', $2, $3, $4, $5, $5
       from jsonb_to_recordset($1::jsonb) as r(
         id uuid, person_id uuid, organization_id uuid, unit_id uuid, ${TITLE_SHAPE}
       )`,
      [
        JSON.stringify(
          assignments.map((assignment) => ({
            id: assignment.id,
            person_id: assignment.personId,
            organization_id: assignment.organizationId,
            unit_id: assignment.organizationalUnitId,
            ...titleJson(assignment.title),
          })),
        ),
        provenance.sourceDocumentId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
  }

  /**
   * A new title or unit, each assignment at most once per call.
   *
   * The assignment cites the file its title came from. When a file gives only
   * one of the two, the unit's own source is kept as an observation, because
   * one citation cannot serve values from two files.
   */
  async changeAssignments(
    changes: readonly AssignmentChange[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (changes.length === 0) return;
    const rows = JSON.stringify(
      changes.map((change) => ({
        id: change.id,
        unit_id: change.organizationalUnitId,
        unit_given: change.unitGiven,
        has_title: change.title !== null,
        row_number: change.rowNumber,
        ...(change.title === null ? {} : titleJson(change.title)),
      })),
    );
    if (changes.some((change) => change.unitGiven !== (change.title !== null)))
      await this.client.query(
        `insert into source_observations (
           source_document_version_id, evidence_class, entity_type, entity_id, record_key, field,
           value_raw, value_normalized, extraction_method_code, confidence, selector, observed_at
         )
         select case when r.unit_given then $2::uuid else earlier.id end, 'contact',
                'employment_assignment', emp.id, 'assignment:' || emp.id || ':' || unit.id,
                'organizational_unit', coalesce(unit.name_source_value, unit.name), unit.name,
                case when r.unit_given then $3 else emp.extraction_method_code end,
                case when r.unit_given then $4::numeric else emp.confidence end,
                case when r.unit_given then 'row:' || r.row_number end,
                case when r.unit_given then $5::timestamptz else emp.last_seen_at end
         from jsonb_to_recordset($1::jsonb) as r(
           id uuid, unit_id uuid, unit_given boolean, has_title boolean, row_number integer
         )
         join employment_assignments emp on emp.id = r.id
         join organizational_units unit on unit.id = r.unit_id
         cross join lateral (
           select version.id from source_document_versions version
           where version.source_document_id = emp.source_document_id
           order by version.version desc limit 1
         ) earlier
         where r.unit_given <> r.has_title
           and (r.unit_given or not exists (
             select 1 from source_observations known
             where known.entity_type = 'employment_assignment' and known.entity_id = emp.id
               and known.field = 'organizational_unit' and known.value_normalized = unit.name
           ))
         on conflict (source_document_version_id, record_key, field) do nothing`,
        [
          rows,
          provenance.sourceDocumentVersionId,
          METHOD,
          SUPPLIED_CONFIDENCE,
          provenance.observedAt,
        ],
      );
    await this.client.query(
      `update employment_assignments emp set
         assignment_status = 'active',
         organizational_unit_id = r.unit_id,
         title_published = case when r.has_title then r.title_published else emp.title_published end,
         title_normalized = case when r.has_title then r.title_normalized else emp.title_normalized end,
         role_category_code = case when r.has_title then r.role_category_code else emp.role_category_code end,
         job_family_code = case when r.has_title then r.job_family_code else emp.job_family_code end,
         seniority_code = case when r.has_title then r.seniority_code else emp.seniority_code end,
         specialty = case when r.has_title then r.specialty else emp.specialty end,
         normalization_method = case when r.has_title
           then r.normalization_method::normalization_method else emp.normalization_method end,
         normalization_rule_source = case when r.has_title
           then r.rule_source else emp.normalization_rule_source end,
         taxonomy_version = case when r.has_title then r.taxonomy_version else emp.taxonomy_version end,
         normalization_confidence = case when r.has_title
           then r.normalization_confidence else emp.normalization_confidence end,
         source_document_id = case when r.has_title then $2 else emp.source_document_id end,
         extraction_method_code = case when r.has_title then $3 else emp.extraction_method_code end,
         confidence = case when r.has_title then $4 else emp.confidence end
       from jsonb_to_recordset($1::jsonb) as r(id uuid, unit_id uuid, has_title boolean, ${TITLE_SHAPE})
       where emp.id = r.id`,
      [rows, provenance.sourceDocumentId, METHOD, SUPPLIED_CONFIDENCE],
    );
  }

  async insertAddresses(
    addresses: readonly AddressWrite[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (addresses.length === 0) return;
    await this.client.query(
      `insert into email_addresses (
         id, person_id, employment_assignment_id, organization_id, address, address_normalized,
         domain, local_part, classification, source_value, source_document_id,
         extraction_method_code, confidence, first_seen_at, last_seen_at
       )
       select r.id, r.person_id, r.assignment_id, r.organization_id, r.normalized, r.normalized,
              split_part(r.normalized, '@', 2), split_part(r.normalized, '@', 1),
              r.classification::email_classification, r.published, $2, $3, $4, $5, $5
       from jsonb_to_recordset($1::jsonb) as r(
         id uuid, person_id uuid, assignment_id uuid, organization_id uuid, published text,
         normalized text, classification text
       )`,
      [
        JSON.stringify(
          addresses.map((address) => ({
            id: address.id,
            person_id: address.personId,
            assignment_id: address.employmentAssignmentId,
            organization_id: address.organizationId,
            published: address.addressPublished,
            normalized: address.addressNormalized,
            classification: address.classification,
          })),
        ),
        provenance.sourceDocumentId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
  }

  /** Point an address at the assignment that is now current for its holder. */
  async relinkAddresses(
    links: readonly { emailAddressId: Uuid; employmentAssignmentId: Uuid }[],
  ): Promise<void> {
    if (links.length === 0) return;
    await this.client.query(
      `update email_addresses ea set employment_assignment_id = link.assignment_id
       from unnest($1::uuid[], $2::uuid[]) as link(email_address_id, assignment_id)
       where ea.id = link.email_address_id
         and ea.employment_assignment_id is distinct from link.assignment_id`,
      [links.map((link) => link.emailAddressId), links.map((link) => link.employmentAssignmentId)],
    );
  }

  /** Returns how many phones were new. */
  async recordPhones(
    phones: readonly PhoneWrite[],
    provenance: SuppliedProvenance,
  ): Promise<number> {
    if (phones.length === 0) return 0;
    const result = await this.client.query<{ created: boolean }>(
      `insert into contact_points (
         person_id, employment_assignment_id, organization_id, contact_point_type_code, value,
         value_normalized, source_value, source_document_id, extraction_method_code, confidence,
         first_seen_at, last_seen_at
       )
       select r.person_id, r.assignment_id, r.organization_id, 'work_phone', r.value, r.normalized,
              r.source_value, $2, $3, $4, $5, $5
       from jsonb_to_recordset($1::jsonb) as r(
         person_id uuid, assignment_id uuid, organization_id uuid, value text, normalized text,
         source_value text
       )
       on conflict (person_id, organization_id, contact_point_type_code, value_normalized)
       do update set last_seen_at = excluded.last_seen_at
         where contact_points.last_seen_at < excluded.last_seen_at
       returning (xmax = 0) as created`,
      [
        JSON.stringify(
          phones.map((phone) => ({
            person_id: phone.personId,
            assignment_id: phone.employmentAssignmentId,
            organization_id: phone.organizationId,
            value: phone.value,
            normalized: phone.valueNormalized,
            source_value: phone.sourceValue,
          })),
        ),
        provenance.sourceDocumentId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
    return result.rows.filter((row) => row.created).length;
  }

  async recordObservations(
    observations: readonly ObservationWrite[],
    provenance: SuppliedProvenance,
  ): Promise<void> {
    if (observations.length === 0) return;
    await this.client.query(
      `insert into source_observations (
         source_document_version_id, evidence_class, entity_type, entity_id, record_key, field,
         value_raw, value_normalized, extraction_method_code, confidence, selector, observed_at
       )
       select $2, 'contact', r.entity_type, r.entity_id, r.record_key, r.field, r.value_raw,
              r.value, $3, $4, 'row:' || r.row_number, $5
       from jsonb_to_recordset($1::jsonb) as r(
         entity_type text, entity_id uuid, record_key text, field text, value text,
         value_raw text, row_number integer
       )
       on conflict (source_document_version_id, record_key, field) do nothing`,
      [
        JSON.stringify(
          observations.map((observation) => ({
            entity_type: observation.entityType,
            entity_id: observation.entityId,
            record_key: observation.recordKey,
            field: observation.field,
            value: observation.value,
            value_raw: observation.valueRaw,
            row_number: observation.rowNumber,
          })),
        ),
        provenance.sourceDocumentVersionId,
        METHOD,
        SUPPLIED_CONFIDENCE,
        provenance.observedAt,
      ],
    );
  }

  /** Widen the seen window. Rows already covering the date are not touched. */
  async markSeen(
    table: 'people' | 'employment_assignments' | 'email_addresses',
    ids: readonly Uuid[],
    observedAt: Timestamp,
  ): Promise<void> {
    if (ids.length === 0) return;
    await this.client.query(
      `update ${table} set
         first_seen_at = least(first_seen_at, $2::timestamptz),
         last_seen_at = greatest(last_seen_at, $2::timestamptz)
       where id = any($1::uuid[])
         and (first_seen_at > $2::timestamptz or last_seen_at < $2::timestamptz)`,
      [[...ids], observedAt],
    );
  }
}

export function unitKey(organizationId: Uuid, nameNormalized: string): string {
  return `${organizationId}|${nameNormalized}`;
}

const TITLE_SHAPE = `title_published text, title_normalized text, role_category_code text,
  job_family_code text, seniority_code text, specialty text, normalization_method text,
  rule_source text, taxonomy_version text, normalization_confidence numeric`;

function titleJson(title: TitleWrite): Record<string, unknown> {
  return {
    title_published: title.titlePublished,
    title_normalized: title.titleNormalized,
    role_category_code: title.roleCategoryCode,
    job_family_code: title.jobFamilyCode,
    seniority_code: title.seniorityCode,
    specialty: title.specialty,
    normalization_method: title.normalizationMethod,
    rule_source: title.normalizationRuleSource,
    taxonomy_version: title.taxonomyVersion,
    normalization_confidence: title.normalizationConfidence,
  };
}
