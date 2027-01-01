import { newUuid } from '@public-workforce/core';
import type { KnownOrganization, NewSuppliedOrganization } from '@public-workforce/database';
import type { Uuid } from '@public-workforce/shared-types';
import type { PreparedRow } from './prepare-row.js';

/** Every row that names the same employer in one file. */
export interface EmployerGroup {
  name: string;
  nameNormalized: string;
  stateCode: string;
  organizationTypeCode: string;
  sectorCode: string;
  governmentLevelCode: string | null;
  domains: Map<string, number>;
  cities: Map<string, number>;
  sourcePageUrl: string;
  /** Rows that could be stored if the organization is settled. */
  storableRows: number;
}

/**
 * The database requires a published name on every person, and a name worked out
 * from an address is not one. Such a row waits until the schema can say so.
 */
export const WORKED_OUT_NAME_REASON = 'name_not_published_and_schema_requires_one';

export interface OrganizationPlan {
  /** Organization id or the reason there is none, by group key. */
  decisions: Map<string, { organizationId: Uuid } | { reason: string }>;
  create: NewSuppliedOrganization[];
  sectors: Map<Uuid, { sectorCode: string; governmentLevelCode: string | null }>;
  /** Who mail at a domain belongs to, per state, as `state|domain`. */
  domainOwners: Map<string, Set<Uuid>>;
  /** Matched on the mail domain although the file uses another name. */
  matchedUnderAnotherName: { stateCode: string; fileName: string; storedName: string }[];
  matchedByDomain: number;
  matchedByName: number;
}

export function groupKey(row: PreparedRow): string {
  return `${row.stateCode}|${row.employer.organizationTypeCode}|${row.organizationNameNormalized}`;
}

export function addToGroups(groups: Map<string, EmployerGroup>, row: PreparedRow): void {
  const key = groupKey(row);
  let group = groups.get(key);
  if (group === undefined) {
    group = {
      name: row.organizationName,
      nameNormalized: row.organizationNameNormalized,
      stateCode: row.stateCode,
      organizationTypeCode: row.employer.organizationTypeCode,
      sectorCode: row.employer.sectorCode,
      governmentLevelCode: row.employer.governmentLevelCode,
      domains: new Map(),
      cities: new Map(),
      sourcePageUrl: row.sourcePageUrl,
      storableRows: 0,
    };
    groups.set(key, group);
  }
  if (row.kind === 'office' || row.name !== null) group.storableRows += 1;
  if (row.address !== null) increment(group.domains, row.address.domain);
  if (row.city !== null) increment(group.cities, row.city);
}

/**
 * Decide which organization each employer in the file is.
 *
 * In order: the one whose mail domains include the employer's, the one with
 * exactly this name in the same state and kind, or a new one flagged for
 * review. Two candidates are never settled by preference. They are narrowed by
 * the exact name or the rows are set aside for a person.
 */
export function planOrganizations(
  groups: ReadonlyMap<string, EmployerGroup>,
  known: readonly KnownOrganization[],
): OrganizationPlan {
  const byDomain = new Map<string, KnownOrganization[]>();
  const byName = new Map<string, KnownOrganization[]>();
  for (const organization of known) {
    for (const stateCode of organization.stateCodes) {
      for (const domain of organization.emailDomains)
        append(byDomain, `${stateCode}|${domain}`, organization);
      append(
        byName,
        `${stateCode}|${organization.organizationTypeCode}|${organization.nameNormalized}`,
        organization,
      );
    }
  }
  // An organization the file also names outright keeps its own rows. Another
  // employer in the same file sharing its mail domain is a different body.
  const namedInFile = new Set(
    [...groups.keys()].flatMap((key) => (byName.get(key) ?? []).map((entry) => entry.id)),
  );

  const plan: OrganizationPlan = {
    decisions: new Map(),
    create: [],
    sectors: new Map(),
    domainOwners: new Map(
      [...byDomain].map(([key, owners]) => [key, new Set(owners.map((owner) => owner.id))]),
    ),
    matchedUnderAnotherName: [],
    matchedByDomain: 0,
    matchedByName: 0,
  };

  for (const [key, group] of groups) {
    const domain = mostFrequent(group.domains)[0] ?? null;
    const named = byName.get(key) ?? [];
    const sharing = domain === null ? [] : (byDomain.get(`${group.stateCode}|${domain}`) ?? []);
    const both = sharing.filter((entry) => named.includes(entry));

    let match: KnownOrganization | null = null;
    let via: 'domain' | 'name' = 'domain';
    if (both.length === 1) {
      match = both[0] ?? null;
    } else if (sharing.length > 0 && named.length > 0 && both.length === 0) {
      plan.decisions.set(key, { reason: 'organization_domain_and_name_disagree' });
      continue;
    } else if (sharing.length === 1 && !namedInFile.has((sharing[0] as KnownOrganization).id)) {
      match = sharing[0] ?? null;
    } else if (sharing.length > 1) {
      plan.decisions.set(key, { reason: 'organization_domain_matches_several' });
      continue;
    } else if (named.length === 1) {
      match = named[0] ?? null;
      via = 'name';
    } else if (named.length > 1) {
      plan.decisions.set(key, { reason: 'organization_name_matches_several' });
      continue;
    }

    if (match !== null) {
      plan.decisions.set(key, { organizationId: match.id });
      plan.sectors.set(match.id, match);
      if (via === 'domain') plan.matchedByDomain += 1;
      else plan.matchedByName += 1;
      if (match.nameNormalized !== group.nameNormalized)
        plan.matchedUnderAnotherName.push({
          stateCode: group.stateCode,
          fileName: group.name,
          storedName: match.name,
        });
      continue;
    }

    if (group.storableRows === 0) {
      plan.decisions.set(key, { reason: WORKED_OUT_NAME_REASON });
      continue;
    }
    const id = newUuid();
    plan.create.push({
      id,
      name: group.name,
      nameNormalized: group.nameNormalized,
      organizationTypeCode: group.organizationTypeCode,
      sectorCode: group.sectorCode,
      governmentLevelCode: group.governmentLevelCode,
      stateCode: group.stateCode,
      emailDomain: domain,
      cities: mostFrequent(group.cities),
      sourcePageUrl: group.sourcePageUrl,
    });
    plan.decisions.set(key, { organizationId: id });
    plan.sectors.set(id, group);
    if (domain !== null) {
      const ownerKey = `${group.stateCode}|${domain}`;
      const owners = plan.domainOwners.get(ownerKey) ?? new Set<Uuid>();
      owners.add(id);
      plan.domainOwners.set(ownerKey, owners);
    }
  }
  return plan;
}

/** Most frequent first, then alphabetical, so the same file always decides the same. */
function mostFrequent(counts: ReadonlyMap<string, number>): string[] {
  return [...counts]
    .sort(([a, countA], [b, countB]) => countB - countA || (a < b ? -1 : 1))
    .map(([value]) => value);
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function append<T>(map: Map<string, T[]>, key: string, value: T): void {
  const held = map.get(key);
  if (held === undefined) map.set(key, [value]);
  else held.push(value);
}
