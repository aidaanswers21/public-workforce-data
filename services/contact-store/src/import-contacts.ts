import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  SourcePolicyRegistry,
  newUuid,
  normalizeKey,
  normalizeTitle,
  sha256,
  type Clock,
  type NormalizedTitle,
  type TitleRuleSet,
} from '@public-workforce/core';
import {
  EmailDomainVerdictRepository,
  EmailValidationRepository,
  SourcePolicyRepository,
  SuppliedContactRepository,
  SuppliedFileRepository,
  runAtomically,
  unitKey,
  type AddressValidationInput,
  type AddressWrite,
  type AssignmentChange,
  type AssignmentWrite,
  type DomainVerdictRun,
  type HeldAddress,
  type HeldAssignment,
  type ObservationWrite,
  type PersonWrite,
  type PhoneWrite,
  type SqlClient,
  type SuppliedProvenance,
  type TitleWrite,
  type UnitWrite,
} from '@public-workforce/database';
import type { Uuid } from '@public-workforce/shared-types';
import { parseDelimitedObjects } from './delimited.js';
import {
  WORKED_OUT_NAME_REASON,
  addToGroups,
  groupKey,
  planOrganizations,
  type EmployerGroup,
  type OrganizationPlan,
} from './organizations.js';
import {
  CONTACT_FILE_COLUMNS,
  prepareRow,
  type EmployerLabel,
  type PreparedAddress,
  type PreparedRow,
  type RowContext,
} from './prepare-row.js';

/** Marks a result that came in a supplied file rather than from a provider we called. */
export const SUPPLIED_FILE_PROVIDER = 'supplied_file';

const BATCH_SIZE = 1_000;

export interface ContactImportSettings {
  labels: readonly EmployerLabel[];
  states: readonly { code: string; name: string }[];
  vocabulary: RowContext['vocabulary'];
  /** Title rules for one kind of employer. Called once per kind. */
  titleRules: (scope: { sectorCode: string; governmentLevelCode: string | null }) => TitleRuleSet;
}

export interface ContactImportInput {
  filePath: string;
  artifactId: string;
  /** The day the address checks in the file were run, `YYYY-MM-DD`. */
  verifiedOn: string;
  apply: boolean;
  recordedBy: string;
  operatorNote?: string;
  /** Where the original is kept in private storage. */
  archiveKey?: string;
  includeWithoutEmail?: boolean;
  onReject?: (entry: { row: number; reason: string }) => void | Promise<void>;
  onProgress?: (rows: number) => void;
  batchSize?: number;
}

export interface ContactImportSummary {
  mode: 'dry_run' | 'applied';
  artifactId: string;
  sha256: string;
  verifiedOn: string;
  alreadyImported: boolean;
  rows: number;
  skippedWithoutEmail: number;
  quarantined: number;
  quarantinedByReason: Record<string, number>;
  /** Optional values left out of rows that were kept. */
  droppedValues: Record<string, number>;
  sourcePagesWithoutPolicy: number;
  organizations: {
    created: number;
    matchedByDomain: number;
    matchedByName: number;
    matchedUnderAnotherName: OrganizationPlan['matchedUnderAnotherName'];
  };
  units: { created: number };
  people: { created: number; alreadyHeld: number };
  offices: { created: number; alreadyHeld: number };
  assignmentsChanged: number;
  validationResultsAdded: number;
  phonesAdded: number;
  verdicts: DomainVerdictRun | null;
}

/**
 * Load a supplied contact file.
 *
 * The file is read twice. The first pass hashes it and learns which employers
 * it names, because an employer's mail domain is only known once every row has
 * been seen. The second pass writes people in batches, each in one
 * transaction. A run that stops part way is finished by running it again:
 * everything already written is found and left alone.
 */
export async function importContactFile(
  client: SqlClient,
  settings: ContactImportSettings,
  input: ContactImportInput,
  clock: Clock = () => new Date(),
): Promise<ContactImportSummary> {
  assertVerifiedOn(input.verifiedOn, clock());
  if (input.artifactId.trim().length === 0) throw new Error('an artifact id is required');
  if (input.recordedBy.trim().length === 0) throw new Error('say who is loading the file');

  const contacts = new SuppliedContactRepository(client);
  const files = new SuppliedFileRepository(client, clock);
  const missing = await contacts.missingOrganizationTypes(
    settings.labels.map((label) => label.organizationTypeCode),
  );
  if (missing.length > 0)
    throw new Error(
      `the database does not know organization type ${missing.join(', ')}; run the seed-reference command first`,
    );
  const context: RowContext = {
    labels: new Map(settings.labels.map((label) => [label.label.toLowerCase(), label])),
    states: new Map(
      settings.states.flatMap(({ code, name }) => [
        [code.toLowerCase(), code],
        [name.toLowerCase(), code],
      ]),
    ),
    vocabulary: settings.vocabulary,
    policies: new SourcePolicyRegistry(await new SourcePolicyRepository(client).list()),
    includeWithoutEmail: input.includeWithoutEmail === true,
  };

  const groups = new Map<string, EmployerGroup>();
  const domains = new Set<string>();
  const fileHash = await readRows(input.filePath, (values, rowNumber) => {
    const outcome = prepareRow(values, rowNumber, context);
    if (outcome.outcome !== 'prepared') return;
    addToGroups(groups, outcome.row);
    if (outcome.row.address !== null) domains.add(outcome.row.address.domain);
  });
  const fileIdentity = {
    kind: 'contact_file' as const,
    artifactId: input.artifactId.trim(),
    sha256: fileHash,
    verifiedOn: input.verifiedOn,
  };
  const existingFile = await files.assertSameFile(fileIdentity);

  const stateCodes = [...new Set([...groups.values()].map((group) => group.stateCode))];
  let plan = planOrganizations(groups, await contacts.organizationsInStates(stateCodes));
  let provenance: SuppliedProvenance | null = null;
  let fileId: Uuid | null = null;
  const observedAt = `${input.verifiedOn}T00:00:00.000Z`;
  if (input.apply) {
    const file = await files.record({
      ...fileIdentity,
      operatorNote: input.operatorNote ?? null,
      recordedBy: input.recordedBy.trim(),
      contentType: 'text/csv',
      storageKey: input.archiveKey ?? null,
    });
    const recorded: SuppliedProvenance = {
      sourceDocumentId: file.sourceDocumentId,
      sourceDocumentVersionId: file.sourceDocumentVersionId,
      observedAt,
    };
    provenance = recorded;
    fileId = file.id;
    // Decided again under the lock, so a second run started at the same moment
    // sees the organizations this one made instead of making them twice.
    plan = await runAtomically(client, async (tx) => {
      const scoped = new SuppliedContactRepository(tx);
      await scoped.lock();
      const settled = planOrganizations(groups, await scoped.organizationsInStates(stateCodes));
      await scoped.createOrganizations(settled.create, recorded);
      return settled;
    });
  }

  const summary: ContactImportSummary = {
    mode: input.apply ? 'applied' : 'dry_run',
    artifactId: fileIdentity.artifactId,
    sha256: fileHash,
    verifiedOn: input.verifiedOn,
    alreadyImported: existingFile?.completedAt != null,
    rows: 0,
    skippedWithoutEmail: 0,
    quarantined: 0,
    quarantinedByReason: {},
    droppedValues: {},
    sourcePagesWithoutPolicy: 0,
    organizations: {
      created: plan.create.length,
      matchedByDomain: plan.matchedByDomain,
      matchedByName: plan.matchedByName,
      matchedUnderAnotherName: plan.matchedUnderAnotherName,
    },
    units: { created: 0 },
    people: { created: 0, alreadyHeld: 0 },
    offices: { created: 0, alreadyHeld: 0 },
    assignmentsChanged: 0,
    validationResultsAdded: 0,
    phonesAdded: 0,
    verdicts: null,
  };
  const reject = async (row: number, reason: string): Promise<void> => {
    summary.quarantined += 1;
    count(summary.quarantinedByReason, reason);
    await input.onReject?.({ row, reason });
  };

  const titles = new TitleCache(settings.titleRules);
  const seenAddresses = new Set<string>();
  const seenWithoutEmail = new Set<string>();
  const newUnits = new Set<string>();
  let batch: PlacedRow[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const rows = batch;
    batch = [];
    const run = (tx: SqlClient): Promise<BatchOutcome> =>
      storeBatch(tx, rows, {
        provenance,
        observedAt,
        artifactId: fileIdentity.artifactId,
        titles,
        plan,
        newUnits,
        mayChange: existingFile?.completedAt == null,
      });
    const outcome = provenance === null ? await run(client) : await runAtomically(client, run);
    for (const entry of outcome.rejected) await reject(entry.row, entry.reason);
    summary.units.created += outcome.unitsCreated;
    summary.people.created += outcome.peopleCreated;
    summary.people.alreadyHeld += outcome.peopleHeld;
    summary.offices.created += outcome.officesCreated;
    summary.offices.alreadyHeld += outcome.officesHeld;
    summary.assignmentsChanged += outcome.assignmentsChanged;
    summary.validationResultsAdded += outcome.validationResultsAdded;
    summary.phonesAdded += outcome.phonesAdded;
    input.onProgress?.(summary.rows);
  };

  const secondHash = await readRows(input.filePath, async (values, rowNumber) => {
    summary.rows += 1;
    const outcome = prepareRow(values, rowNumber, context);
    if (outcome.outcome === 'skipped_without_email') {
      summary.skippedWithoutEmail += 1;
      return;
    }
    if (outcome.outcome === 'rejected') return reject(rowNumber, outcome.reason);
    const row = outcome.row;
    const decision = plan.decisions.get(groupKey(row));
    if (decision === undefined) throw new Error('the file changed while it was being read');
    if ('reason' in decision) return reject(rowNumber, decision.reason);
    if (row.address !== null) {
      if (seenAddresses.has(row.address.normalized))
        return reject(rowNumber, 'address_repeated_in_file');
      const owners = plan.domainOwners.get(`${row.stateCode}|${row.address.domain}`);
      if (owners !== undefined && !owners.has(decision.organizationId))
        return reject(rowNumber, 'address_domain_belongs_to_another_organization');
      seenAddresses.add(row.address.normalized);
    } else {
      const key = identityKeyOf(row, decision.organizationId);
      if (seenWithoutEmail.has(key)) return reject(rowNumber, 'person_without_email_repeated');
      seenWithoutEmail.add(key);
    }
    for (const reason of row.dropped) count(summary.droppedValues, reason);
    if (context.policies.evaluate(row.sourcePageUrl).policyId === null)
      summary.sourcePagesWithoutPolicy += 1;
    batch.push({ row, organizationId: decision.organizationId });
    if (batch.length >= (input.batchSize ?? BATCH_SIZE)) await flush();
  });
  await flush();
  if (secondHash !== fileHash) throw new Error('the file changed while it was being read');

  if (provenance !== null && fileId !== null) {
    summary.verdicts = await new EmailDomainVerdictRepository(client, clock).evaluate({
      actor: input.recordedBy.trim(),
      domains: [...domains],
      sourceDocumentId: provenance.sourceDocumentId,
    });
    await files.complete(fileId, {
      rows: summary.rows,
      skippedWithoutEmail: summary.skippedWithoutEmail,
      quarantined: summary.quarantined,
      quarantinedByReason: summary.quarantinedByReason,
      organizationsCreated: summary.organizations.created,
      people: summary.people,
      offices: summary.offices,
    });
  }
  return summary;
}

interface PlacedRow {
  row: PreparedRow;
  organizationId: Uuid;
}

interface BatchOutcome {
  rejected: { row: number; reason: string }[];
  unitsCreated: number;
  peopleCreated: number;
  peopleHeld: number;
  officesCreated: number;
  officesHeld: number;
  assignmentsChanged: number;
  validationResultsAdded: number;
  phonesAdded: number;
}

/**
 * Work out and write one batch. Without provenance it only works it out, which
 * is what makes a dry run report the same numbers the real run will.
 */
async function storeBatch(
  client: SqlClient,
  rows: readonly PlacedRow[],
  run: {
    provenance: SuppliedProvenance | null;
    observedAt: string;
    artifactId: string;
    titles: TitleCache;
    plan: OrganizationPlan;
    newUnits: Set<string>;
    /** False once this file has been loaded: a repeat may add, never rewrite. */
    mayChange: boolean;
  },
): Promise<BatchOutcome> {
  const contacts = new SuppliedContactRepository(client);
  if (run.provenance !== null) await contacts.lock();

  const outcome: BatchOutcome = {
    rejected: [],
    unitsCreated: 0,
    peopleCreated: 0,
    peopleHeld: 0,
    officesCreated: 0,
    officesHeld: 0,
    assignmentsChanged: 0,
    validationResultsAdded: 0,
    phonesAdded: 0,
  };
  const held = groupBy(
    await contacts.heldAddresses(
      rows.flatMap(({ row, organizationId }) =>
        row.address === null ? [] : [{ organizationId, addressNormalized: row.address.normalized }],
      ),
    ),
    (entry) => `${entry.organizationId}|${entry.addressNormalized}`,
  );
  const byIdentity = await contacts.peopleByIdentityKey(
    rows
      .filter(({ row }) => row.kind === 'person')
      .map(({ row, organizationId }) => identityKeyOf(row, organizationId)),
  );

  const kept: {
    placed: PlacedRow;
    personId: Uuid | null;
    isNew: boolean;
    email: HeldAddress | null;
  }[] = [];
  for (const placed of rows) {
    const { row, organizationId } = placed;
    const reject = (reason: string): void => {
      outcome.rejected.push({ row: row.rowNumber, reason });
    };
    const holders =
      row.address === null ? [] : (held.get(`${organizationId}|${row.address.normalized}`) ?? []);
    const people = [...new Set(holders.flatMap((entry) => entry.personId ?? []))];
    const office = holders.find((entry) => entry.personId === null) ?? null;

    if (row.kind === 'office') {
      if (people.length > 0) reject('office_address_held_by_a_person');
      else kept.push({ placed, personId: null, isNew: office === null, email: office });
      continue;
    }
    if (office !== null) {
      reject('address_held_as_an_office');
      continue;
    }
    if (people.length > 1) {
      reject('address_held_by_several_people');
      continue;
    }
    const personId = people[0] ?? byIdentity.get(identityKeyOf(row, organizationId)) ?? null;
    if (personId === null && row.name === null) {
      reject(WORKED_OUT_NAME_REASON);
      continue;
    }
    kept.push({
      placed,
      personId: personId ?? newUuid(),
      isNew: personId === null,
      email: holders.find((entry) => entry.personId === personId) ?? null,
    });
  }

  // Units first: an assignment has to point at one.
  const units = new Map<string, UnitWrite>();
  for (const { placed, personId } of kept) {
    const unit = placed.row.unit;
    if (unit === null || personId === null) continue;
    units.set(unitKey(placed.organizationId, unit.nameNormalized), {
      organizationId: placed.organizationId,
      name: unit.name,
      nameNormalized: unit.nameNormalized,
      nameSourceValue: unit.sourceValue,
    });
  }
  const unitIds =
    run.provenance === null
      ? await contacts.unitIds([...units.values()])
      : await contacts.ensureUnits([...units.values()], run.provenance);
  for (const key of unitIds.missing) {
    if (!run.newUnits.has(key)) outcome.unitsCreated += 1;
    run.newUnits.add(key);
  }

  const assignmentsByPerson = groupBy(
    await contacts.openAssignments(
      kept.flatMap(({ personId, isNew }) => (personId === null || isNew ? [] : [personId])),
    ),
    (assignment) => `${assignment.personId}|${assignment.organizationId}`,
  );

  const newPeople: PersonWrite[] = [];
  const newAssignments: AssignmentWrite[] = [];
  const changes: AssignmentChange[] = [];
  const newAddresses: AddressWrite[] = [];
  const links: { emailAddressId: Uuid; employmentAssignmentId: Uuid }[] = [];
  const phones: PhoneWrite[] = [];
  const observations: ObservationWrite[] = [];
  const results: AddressValidationInput[] = [];
  const seen = { people: [] as Uuid[], assignments: [] as Uuid[], addresses: [] as Uuid[] };

  for (const { placed, personId, isNew, email } of kept) {
    const { row, organizationId } = placed;
    let assignmentId: Uuid | null = null;

    if (personId !== null) {
      const title = run.titles.normalize(row.title, run.plan.sectors.get(organizationId));
      const unit = row.unit;
      const unitId =
        unit === null
          ? null
          : (unitIds.ids.get(unitKey(organizationId, unit.nameNormalized)) ?? null);
      if (isNew && row.name !== null) {
        outcome.peopleCreated += 1;
        newPeople.push({
          id: personId,
          identityKey: identityKeyOf(row, organizationId),
          fullNamePublished: row.name.full,
          prefix: row.name.prefix,
          firstName: row.name.first,
          middleName: row.name.middle,
          lastName: row.name.last,
          suffix: row.name.suffix,
        });
      } else {
        outcome.peopleHeld += 1;
        seen.people.push(personId);
      }

      const open = assignmentsByPerson.get(`${personId}|${organizationId}`) ?? [];
      const settled = settleAssignment(open, email?.employmentAssignmentId ?? null, {
        title: row.title === null ? null : title,
        unitId,
        unitIsNew: unit !== null && unitId === null,
        observedAt: run.observedAt,
        mayChange: run.mayChange,
      });
      if (settled.kind === 'new') {
        assignmentId = newUuid();
        newAssignments.push({
          id: assignmentId,
          personId,
          organizationId,
          organizationalUnitId: unitId,
          title,
        });
      } else {
        assignmentId = settled.id;
        seen.assignments.push(assignmentId);
        if (settled.change !== null) changes.push(settled.change);
        if (settled.change !== null || settled.moved) outcome.assignmentsChanged += 1;
      }
      if (row.phone !== null)
        phones.push({
          personId,
          employmentAssignmentId: assignmentId,
          organizationId,
          ...row.phone,
        });
    } else if (isNew) {
      outcome.officesCreated += 1;
    } else {
      outcome.officesHeld += 1;
    }

    let emailAddressId: Uuid | null = null;
    if (row.address !== null) {
      if (email === null) {
        emailAddressId = newUuid();
        newAddresses.push({
          id: emailAddressId,
          personId,
          employmentAssignmentId: assignmentId,
          organizationId,
          addressPublished: row.address.published,
          addressNormalized: row.address.normalized,
          classification: row.address.classification,
        });
      } else {
        emailAddressId = email.emailAddressId;
        seen.addresses.push(emailAddressId);
        if (assignmentId !== null && email.employmentAssignmentId !== assignmentId)
          links.push({ emailAddressId, employmentAssignmentId: assignmentId });
      }
      results.push(validationOf(emailAddressId, row.address, run));
    }

    const entity =
      personId !== null
        ? { entityType: 'person' as const, entityId: personId }
        : emailAddressId !== null
          ? { entityType: 'email_address' as const, entityId: emailAddressId }
          : null;
    if (entity === null) continue;
    const observation = {
      ...entity,
      recordKey: sha256(`${run.artifactId}|${row.rowNumber}`),
      rowNumber: row.rowNumber,
    };
    observations.push({
      ...observation,
      field: 'source_page_url',
      value: row.sourcePageUrl,
      valueRaw: row.sourcePagePublished,
    });
    if (row.nameSource !== null)
      observations.push({
        ...observation,
        field: 'name_source',
        value: row.nameSource,
        valueRaw: row.nameSource,
      });
  }

  if (run.provenance === null) {
    outcome.validationResultsAdded = results.length;
    outcome.phonesAdded = phones.length;
    return outcome;
  }
  await contacts.insertPeople(newPeople, run.provenance);
  await contacts.insertAssignments(newAssignments, run.provenance);
  await contacts.changeAssignments(changes, run.provenance);
  await contacts.insertAddresses(newAddresses, run.provenance);
  await contacts.relinkAddresses(links);
  outcome.phonesAdded = await contacts.recordPhones(phones, run.provenance);
  await contacts.recordObservations(observations, run.provenance);
  outcome.validationResultsAdded = await new EmailValidationRepository(client).recordForAddresses(
    results,
  );
  await contacts.markSeen('people', seen.people, run.observedAt);
  await contacts.markSeen('employment_assignments', seen.assignments, run.observedAt);
  await contacts.markSeen('email_addresses', seen.addresses, run.observedAt);
  return outcome;
}

type SettledAssignment =
  { kind: 'new' } | { kind: 'held'; id: Uuid; change: AssignmentChange | null; moved: boolean };

/**
 * Which assignment the row describes now.
 *
 * A later file replaces the title and the unit in place. An empty title or
 * unit says nothing and keeps what is stored, and a file older than what is
 * stored changes nothing.
 */
function settleAssignment(
  open: readonly HeldAssignment[],
  linkedId: Uuid | null,
  next: {
    title: TitleWrite | null;
    unitId: Uuid | null;
    unitIsNew: boolean;
    observedAt: string;
    mayChange: boolean;
  },
): SettledAssignment {
  const current = open.find((entry) => entry.id === linkedId) ?? open[0];
  if (current === undefined) return { kind: 'new' };
  const unchanged = { kind: 'held' as const, id: current.id, change: null, moved: false };
  if (!next.mayChange || next.observedAt < current.lastSeenAt) return unchanged;

  const unitId = next.unitId ?? current.organizationalUnitId;
  const titleNormalized = next.title?.titleNormalized ?? current.titleNormalized;
  if (
    !next.unitIsNew &&
    unitId === current.organizationalUnitId &&
    titleNormalized === current.titleNormalized
  )
    return unchanged;
  const already = open.find(
    (entry) =>
      entry.organizationalUnitId === unitId &&
      entry.titleNormalized === titleNormalized &&
      !next.unitIsNew,
  );
  if (already !== undefined)
    return { kind: 'held', id: already.id, change: null, moved: already.id !== linkedId };
  return {
    kind: 'held',
    id: current.id,
    change: { id: current.id, organizationalUnitId: unitId, title: next.title },
    moved: false,
  };
}

function validationOf(
  emailAddressId: Uuid,
  address: PreparedAddress,
  run: { artifactId: string; observedAt: string },
): AddressValidationInput {
  return {
    emailAddressId,
    provider: SUPPLIED_FILE_PROVIDER,
    providerRequestId: run.artifactId,
    status: address.status,
    raw: { ...address.raw, artifactId: run.artifactId },
    validatedAt: run.observedAt,
  };
}

/**
 * Two people in a supplied file are told apart by address, not by name.
 *
 * The `email:` and `row:` marks cannot occur in a key built from a name, so
 * these never collide with how collected people are identified.
 */
function identityKeyOf(row: PreparedRow, organizationId: Uuid): string {
  return row.address === null
    ? `${organizationId}|name:${normalizeKey(row.name?.full ?? '')}|unit:${row.unit?.nameNormalized ?? ''}`
    : `${organizationId}|email:${row.address.normalized}`;
}

/** A file repeats a few thousand titles across everybody in it. */
class TitleCache {
  private readonly rules = new Map<string, TitleRuleSet>();
  private readonly titles = new Map<string, NormalizedTitle>();

  constructor(private readonly rulesFor: ContactImportSettings['titleRules']) {}

  normalize(
    title: string | null,
    scope: { sectorCode: string; governmentLevelCode: string | null } | undefined,
  ): TitleWrite {
    if (scope === undefined)
      throw new Error('organization has no classification to read titles by');
    const scopeKey = `${scope.sectorCode}|${scope.governmentLevelCode ?? ''}`;
    let rules = this.rules.get(scopeKey);
    if (rules === undefined) {
      rules = this.rulesFor({
        sectorCode: scope.sectorCode,
        governmentLevelCode: scope.governmentLevelCode,
      });
      this.rules.set(scopeKey, rules);
    }
    const key = `${scopeKey}|${title ?? ''}`;
    let normalized = this.titles.get(key);
    if (normalized === undefined) {
      normalized = normalizeTitle(title, rules);
      this.titles.set(key, normalized);
    }
    return {
      titlePublished: normalized.titlePublished,
      titleNormalized: normalized.titleNormalized,
      roleCategoryCode: normalized.roleCategoryCode,
      jobFamilyCode: normalized.jobFamilyCode,
      seniorityCode: normalized.seniorityCode,
      specialty: normalized.specialty,
      normalizationMethod: normalized.method,
      normalizationRuleSource: normalized.ruleSource,
      taxonomyVersion: normalized.taxonomyVersion,
      normalizationConfidence: normalized.confidence,
    };
  }
}

/** Calls back per data row, numbered from 1, and returns the SHA-256 of the bytes read. */
async function readRows(
  filePath: string,
  onRow: (values: Record<string, string>, rowNumber: number) => void | Promise<void>,
): Promise<string> {
  const hash = createHash('sha256');
  async function* hashed(): AsyncGenerator<Uint8Array> {
    for await (const chunk of createReadStream(filePath)) {
      hash.update(chunk as Uint8Array);
      yield chunk as Uint8Array;
    }
  }
  let rowNumber = 0;
  for await (const values of parseDelimitedObjects(hashed())) {
    rowNumber += 1;
    if (rowNumber === 1) {
      const absent = CONTACT_FILE_COLUMNS.filter((column) => !(column in values));
      if (absent.length > 0) throw new Error(`the file has no ${absent.join(', ')} column`);
    }
    const pending = onRow(values, rowNumber);
    if (pending !== undefined) await pending;
  }
  return hash.digest('hex');
}

function assertVerifiedOn(value: string, now: Date): void {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  )
    throw new Error('the verified-on date must be a real date written YYYY-MM-DD');
  if (date.getTime() > now.getTime()) throw new Error('the verified-on date is in the future');
}

function count(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

function groupBy<T>(values: readonly T[], keyOf: (value: T) => string): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const held = grouped.get(key);
    if (held === undefined) grouped.set(key, [value]);
    else held.push(value);
  }
  return grouped;
}
