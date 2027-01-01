import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  SourcePolicyRegistry,
  collapseWhitespace,
  isSendableValidationStatus,
  newUuid,
  normalizeKey,
  normalizeTitle,
  sendabilityRank,
  sendableReason,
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
  type StoredName,
  type ObservationWrite,
  type PersonWrite,
  type PhoneWrite,
  type SqlClient,
  type SuppliedProvenance,
  type TitleWrite,
  type UnitWrite,
} from '@public-workforce/database';
import type { EmailValidationStatus, Uuid } from '@public-workforce/shared-types';
import { readDelimited, type DelimitedRow } from './delimited.js';
import {
  WORKED_OUT_NAME_REASON,
  addToGroups,
  groupKey,
  planOrganizations,
  type EmployerGroup,
  type NameMatchDecision,
  type OrganizationPlan,
} from './organizations.js';
import {
  CONTACT_FILE_COLUMNS,
  prepareRow,
  type EmployerLabel,
  type AddressCheck,
  type PreparedAddress,
  type PreparedRow,
  type PublishedName,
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
  /** What to do with employers matched on their mail domain under another name. */
  nameMatches?: NameMatchDecision;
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
  /**
   * Addresses whose check allowed an export before this file and does not after
   * it, because of a row that was set aside.
   */
  loweredByRowsSetAside: number;
  /**
   * Line breaks inside rows that took in the rows after them: about how many
   * rows were not read. Above zero the file is not marked complete.
   */
  rowsPossiblyMissing: number;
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
  const listed = new Set<string>();
  // One file can list an address twice and disagree with itself. At most one of
  // those rows is stored.
  const leastSendable = new Map<string, EmailValidationStatus>();
  const fileHash = await readRows(input.filePath, (read, rowNumber) => {
    if (damage(read) !== null) return;
    const outcome = prepareRow(read.values, rowNumber, context);
    if (outcome.outcome === 'skipped_without_email') return;
    if (outcome.outcome === 'prepared') {
      const address = outcome.row.address?.normalized;
      addToGroups(groups, outcome.row, address !== undefined && listed.has(address));
      if (address !== undefined) listed.add(address);
    }
    const check = outcome.outcome === 'prepared' ? outcome.row.address : outcome.check;
    if (check === null) return;
    domains.add(check.domain);
    const held = leastSendable.get(check.normalized);
    if (held === undefined || sendabilityRank(check.status) > sendabilityRank(held))
      leastSendable.set(check.normalized, check.status);
  });
  const fileIdentity = {
    kind: 'contact_file' as const,
    artifactId: input.artifactId.trim(),
    sha256: fileHash,
    verifiedOn: input.verifiedOn,
  };
  const existingFile = await files.assertSameFile(fileIdentity);

  const stateCodes = [...new Set([...groups.values()].map((group) => group.stateCode))];
  let plan = planOrganizations(
    groups,
    await contacts.organizationsInStates(stateCodes),
    input.nameMatches,
  );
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
      const settled = planOrganizations(
        groups,
        await scoped.organizationsInStates(stateCodes),
        input.nameMatches,
      );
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
    loweredByRowsSetAside: 0,
    rowsPossiblyMissing: 0,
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
  const lowered = new Set<string>();
  let batch: PlacedRow[] = [];
  let aside: AsideCheck[] = [];
  const setAside = async (
    row: number,
    reason: string,
    check: AddressCheck | null,
  ): Promise<void> => {
    await reject(row, reason);
    if (check !== null) aside.push({ rowNumber: row, check });
    await flushWhenFull();
  };
  const flushWhenFull = async (): Promise<void> => {
    if (batch.length + aside.length >= (input.batchSize ?? BATCH_SIZE)) await flush();
  };
  const flush = async (): Promise<void> => {
    if (batch.length + aside.length === 0) return;
    const rows = batch;
    const checks = aside;
    batch = [];
    aside = [];
    const run = (tx: SqlClient): Promise<BatchOutcome> =>
      storeBatch(tx, rows, checks, {
        leastSendable,
        provenance,
        observedAt,
        artifactId: fileIdentity.artifactId,
        titles,
        plan,
        newUnits,
        lowered,
        mayChange: existingFile?.completedAt == null,
      });
    let outcome: BatchOutcome;
    try {
      outcome = provenance === null ? await run(client) : await runAtomically(client, run);
    } catch (error) {
      const numbers = [...rows.map(({ row }) => row.rowNumber), ...checks.map((c) => c.rowNumber)];
      throw new Error(
        `nothing was stored from rows ${rowRanges(numbers)}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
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

  const secondHash = await readRows(input.filePath, async (read, rowNumber) => {
    summary.rows += 1;
    const damaged = damage(read);
    if (damaged !== null) {
      if (damaged === HOLDS_OTHER_ROWS) summary.rowsPossiblyMissing += lineBreaks(read);
      return reject(rowNumber, damaged);
    }
    const outcome = prepareRow(read.values, rowNumber, context);
    if (outcome.outcome === 'skipped_without_email') {
      summary.skippedWithoutEmail += 1;
      return;
    }
    if (outcome.outcome === 'rejected') return setAside(rowNumber, outcome.reason, outcome.check);
    const row = outcome.row;
    const decision = plan.decisions.get(groupKey(row));
    if (decision === undefined) throw new Error('the file changed while it was being read');
    if ('reason' in decision) return setAside(rowNumber, decision.reason, row.address);
    if (row.address !== null) {
      if (seenAddresses.has(row.address.normalized))
        return setAside(rowNumber, 'address_repeated_in_file', row.address);
      const owners = plan.domainOwners.get(`${row.stateCode}|${row.address.domain}`);
      if (owners !== undefined && !owners.has(decision.organizationId))
        return setAside(rowNumber, 'address_domain_belongs_to_another_organization', row.address);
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
    await flushWhenFull();
  });
  await flush();
  summary.loweredByRowsSetAside = lowered.size;
  if (secondHash !== fileHash) throw new Error('the file changed while it was being read');

  if (provenance !== null && fileId !== null) {
    summary.verdicts = await new EmailDomainVerdictRepository(client, clock).evaluate({
      actor: input.recordedBy.trim(),
      domains: [...domains],
      sourceDocumentId: provenance.sourceDocumentId,
    });
    if (summary.rowsPossiblyMissing === 0)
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

/** The verification result of a row that is not stored itself. */
interface AsideCheck {
  rowNumber: number;
  check: AddressCheck;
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
  aside: readonly AsideCheck[],
  run: {
    leastSendable: ReadonlyMap<string, EmailValidationStatus>;
    provenance: SuppliedProvenance | null;
    observedAt: string;
    artifactId: string;
    titles: TitleCache;
    plan: OrganizationPlan;
    newUnits: Set<string>;
    /** Addresses a row set aside took off the lists, over the whole run. */
    lowered: Set<string>;
    /**
     * False once this file has been loaded. A repeat then leaves alone whoever
     * it has already seen, and still updates a row that was set aside before.
     */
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

  const checks = aside.map((entry) => entry.check);
  const overruled = new Map<string, PreparedAddress>();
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
      if (row.address !== null) checks.push(row.address);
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
    const stored = holders.find((entry) => entry.personId === personId)?.personName ?? null;
    if (row.name !== null && stored !== null && !isSameName(row.name, stored)) {
      reject('published_name_differs_from_stored');
      continue;
    }
    // A name worked out from the address still says whom the title is about.
    if (row.workedOutName !== null && stored !== null && !isSameName(row.workedOutName, stored)) {
      reject('worked_out_name_differs_from_stored');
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
    await contacts.undatedAssignments(
      kept.flatMap(({ personId, isNew }) => (personId === null || isNew ? [] : [personId])),
    ),
    (assignment) => `${assignment.personId}|${assignment.organizationId}`,
  );

  const newPeople: PersonWrite[] = [];
  const newAssignments: AssignmentWrite[] = [];
  // A person with two addresses can have two rows here. Their changes happen in
  // file order, one call each, as they would in two batches.
  const changes: AssignmentChange[][] = [];
  const changesOf = new Map<Uuid, number>();
  const newAddresses: AddressWrite[] = [];
  const links: { emailAddressId: Uuid; employmentAssignmentId: Uuid }[] = [];
  const phones = new Map<string, PhoneWrite>();
  const observations: ObservationWrite[] = [];
  const results = new Map<Uuid, AddressValidationInput>();
  const asideResults = new Map<Uuid, AddressValidationInput>();
  const seen = { people: [] as Uuid[], assignments: [] as Uuid[], addresses: [] as Uuid[] };

  for (const { placed, personId, isNew, email } of kept) {
    const { row, organizationId } = placed;
    let assignmentId: Uuid | null = null;

    if (personId !== null) {
      const title = run.titles.normalize(row.title, run.plan.sectors.get(organizationId));
      const unit = row.unit;
      const key = unit === null ? null : unitKey(organizationId, unit.nameNormalized);
      // A dry run has no id for a unit it would create. The key stands in.
      const unitId = key === null ? null : (unitIds.ids.get(key) ?? key);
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

      const personKey = `${personId}|${organizationId}`;
      const known = assignmentsByPerson.get(personKey) ?? [];
      assignmentsByPerson.set(personKey, known);
      const settled = settleAssignment(known, email?.employmentAssignmentId ?? null, {
        title,
        titleGiven: row.title !== null,
        unitId,
        observedAt: run.observedAt,
        mayChange: run.mayChange,
        rowNumber: row.rowNumber,
      });
      if (settled.kind === 'new') {
        assignmentId = newUuid();
        known.push({
          id: assignmentId,
          personId,
          organizationId,
          organizationalUnitId: unitId,
          titleNormalized: title.titleNormalized,
          isActive: true,
          lastSeenAt: run.observedAt,
        });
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
        if (settled.change !== null) {
          const turn = changesOf.get(personId) ?? 0;
          changesOf.set(personId, turn + 1);
          (changes[turn] ??= []).push(settled.change);
        }
        if (settled.change !== null || settled.moved) outcome.assignmentsChanged += 1;
      }
      if (row.phone !== null)
        phones.set(`${personId}|${organizationId}|${row.phone.valueNormalized}`, {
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
      results.set(emailAddressId, validationOf(emailAddressId, row.address, run));
      // Another row for this address, set aside, says something worse.
      const least = leastOf(row.address, run);
      if (sendabilityRank(least) > sendabilityRank(row.address.status)) {
        asideResults.set(emailAddressId, asideResultOf(emailAddressId, row.address, run));
        overruled.set(row.address.normalized, row.address);
      }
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

  const checkOf = new Map(checks.map((check) => [check.normalized, check]));
  const standings = await contacts.addressStandings([
    ...new Set([...checkOf.keys(), ...overruled.keys()]),
  ]);
  for (const held of standings) {
    const stored = overruled.get(held.addressNormalized);
    const check = stored ?? checkOf.get(held.addressNormalized);
    if (check === undefined) continue;
    const status = leastOf(check, run);
    if (!lowers(status, held.status)) continue;
    for (const emailAddressId of held.emailAddressIds)
      if (!results.has(emailAddressId))
        asideResults.set(emailAddressId, asideResultOf(emailAddressId, check, run));

    const usable = (value: EmailValidationStatus | null): boolean =>
      value !== null && sendableReason(value, held.domainBlocksVerification) !== null;
    if (
      usable(held.status) &&
      !usable(status) &&
      (stored === undefined || usable(stored.status)) &&
      (held.keptAt === null || run.observedAt >= held.keptAt)
    )
      run.lowered.add(held.addressNormalized);
  }

  if (run.provenance === null) {
    outcome.validationResultsAdded = results.size + asideResults.size;
    outcome.phonesAdded = phones.size;
    return outcome;
  }
  await contacts.insertPeople(newPeople, run.provenance);
  await contacts.insertAssignments(newAssignments, run.provenance);
  for (const turn of changes) await contacts.changeAssignments(turn, run.provenance);
  await contacts.insertAddresses(newAddresses, run.provenance);
  await contacts.relinkAddresses(links);
  outcome.phonesAdded = await contacts.recordPhones([...phones.values()], run.provenance);
  await contacts.recordObservations(observations, run.provenance);
  const validations = new EmailValidationRepository(client);
  outcome.validationResultsAdded =
    (await validations.recordForAddresses([...results.values()])) +
    (await validations.recordForAddresses([...asideResults.values()]));
  await contacts.markSeen('people', seen.people, run.observedAt);
  await contacts.markSeen('employment_assignments', seen.assignments, run.observedAt);
  await contacts.markSeen('email_addresses', seen.addresses, run.observedAt);
  return outcome;
}

type SettledAssignment =
  { kind: 'new' } | { kind: 'held'; id: Uuid; change: AssignmentChange | null; moved: boolean };

/**
 * Which assignment the row describes now. Updates `known` to match.
 *
 * A later file replaces the title and the unit in place. An empty title or
 * unit says nothing and keeps what is stored, and a file older than what is
 * stored changes nothing. An ended assignment is never rewritten: the same job
 * seen again is the same row, in force again.
 */
function settleAssignment(
  known: readonly HeldAssignment[],
  linkedId: Uuid | null,
  next: {
    title: TitleWrite;
    titleGiven: boolean;
    unitId: Uuid | null;
    observedAt: string;
    mayChange: boolean;
    rowNumber: number;
  },
): SettledAssignment {
  const active = known.filter((entry) => entry.isActive);
  const current = active.find((entry) => entry.id === linkedId) ?? active[0];
  const unitId = next.unitId ?? current?.organizationalUnitId ?? null;
  const titleNormalized =
    next.titleGiven || current === undefined ? next.title.titleNormalized : current.titleNormalized;
  const isDescribed = (entry: HeldAssignment): boolean =>
    entry.organizationalUnitId === unitId && entry.titleNormalized === titleNormalized;
  const same =
    current !== undefined && isDescribed(current)
      ? current
      : (active.find(isDescribed) ?? known.find(isDescribed));
  const unchanged = (entry: HeldAssignment): SettledAssignment => ({
    kind: 'held',
    id: entry.id,
    change: null,
    moved: false,
  });
  const isStale = (entry: HeldAssignment): boolean =>
    next.mayChange ? next.observedAt < entry.lastSeenAt : next.observedAt <= entry.lastSeenAt;

  const standing = current ?? known.find((entry) => entry.id === linkedId) ?? same ?? known[0];
  if (standing === undefined) return { kind: 'new' };
  if (same === standing && same.isActive) return unchanged(same);
  if (isStale(standing) || (same !== undefined && !same.isActive && isStale(same)))
    return unchanged(standing);
  if (same?.isActive === true)
    return { kind: 'held', id: same.id, change: null, moved: same.id !== linkedId };
  const target = same ?? current;
  if (target === undefined) return { kind: 'new' };
  Object.assign(target, {
    organizationalUnitId: unitId,
    titleNormalized,
    isActive: true,
    lastSeenAt: next.observedAt,
  });
  return {
    kind: 'held',
    id: target.id,
    change: {
      id: target.id,
      organizationalUnitId: unitId,
      unitGiven: next.unitId !== null,
      title: next.titleGiven ? next.title : null,
      rowNumber: next.rowNumber,
    },
    moved: target.id !== linkedId,
  };
}

interface ResultRun {
  artifactId: string;
  observedAt: string;
  leastSendable: ReadonlyMap<string, EmailValidationStatus>;
}

/** What one row says about its address. */
function validationOf(
  emailAddressId: Uuid,
  check: AddressCheck,
  run: ResultRun,
): AddressValidationInput {
  return {
    emailAddressId,
    provider: SUPPLIED_FILE_PROVIDER,
    providerRequestId: run.artifactId,
    status: check.status,
    raw: { ...check.raw, artifactId: run.artifactId },
    validatedAt: run.observedAt,
  };
}

/** What the rows that were set aside say: the least sendable result in the file. */
function asideResultOf(
  emailAddressId: Uuid,
  check: AddressCheck,
  run: ResultRun,
): AddressValidationInput {
  return {
    ...validationOf(emailAddressId, check, run),
    status: leastOf(check, run),
    raw: { artifactId: run.artifactId },
    fromRowSetAside: true,
  };
}

function leastOf(check: AddressCheck, run: ResultRun): EmailValidationStatus {
  return run.leastSendable.get(check.normalized) ?? check.status;
}

/**
 * Whether the result of a row that was set aside may count.
 *
 * It may take an address further from a list and never closer to one. A result
 * that changes nothing is left out too, because its date would outrank an older
 * bad one that arrives later.
 */
function lowers(status: EmailValidationStatus, standing: EmailValidationStatus | null): boolean {
  return (
    !isSendableValidationStatus(status) ||
    (standing !== null && sendabilityRank(status) > sendabilityRank(standing))
  );
}

/**
 * Whether a name in a file can be the stored one.
 *
 * Case, spacing, punctuation and accents do not count, and neither does a
 * middle name or suffix only one side has, even written as an initial after the
 * first name. Anything else may be somebody new at the address.
 */
function isSameName(given: PublishedName, stored: StoredName): boolean {
  if (nameKey(given.full) === nameKey(stored.full)) return true;
  const compatible = (a: string, b: string): boolean => a === '' || b === '' || a === b;
  const [a, b] = [nameParts(given), nameParts(stored)];
  return (
    a.first !== '' &&
    a.last !== '' &&
    a.first === b.first &&
    a.last === b.last &&
    compatible(a.middle.slice(0, 1), b.middle.slice(0, 1)) &&
    compatible(a.suffix, b.suffix)
  );
}

/** Words joined by hyphens, with punctuation dropped rather than read as a space. */
function nameKey(value: string | null): string {
  if (value === null) return '';
  return (
    normalizeKey(value.replace(/[^\p{L}\p{M}\p{N}\s]/gu, '')) ||
    collapseWhitespace(value).toLowerCase()
  );
}

function nameParts(name: StoredName): Record<'first' | 'middle' | 'last' | 'suffix', string> {
  const joined = (value: string): string => value.replace(/-/g, '');
  const first = nameKey(name.first);
  const middle = nameKey(name.middle);
  const initial = middle === '' ? /^(.+)-([a-z])$/.exec(first) : null;
  return {
    first: joined(initial?.[1] ?? first),
    middle: initial?.[2] ?? middle,
    last: joined(nameKey(name.last)),
    suffix: nameKey(name.suffix),
  };
}

/** `1 to 3, 7`, so an error over a whole batch stays readable. */
function rowRanges(numbers: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const number of [...numbers].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last !== undefined && number <= last[1] + 1) last[1] = number;
    else ranges.push([number, number]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from} to ${to}`)).join(', ');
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
  onRow: (row: DelimitedRow, rowNumber: number) => void | Promise<void>,
): Promise<string> {
  const hash = createHash('sha256');
  async function* hashed(): AsyncGenerator<Uint8Array> {
    for await (const chunk of createReadStream(filePath)) {
      hash.update(chunk as Uint8Array);
      yield chunk as Uint8Array;
    }
  }
  let rowNumber = 0;
  for await (const row of readDelimited(hashed(), CONTACT_FILE_COLUMNS, 'the file')) {
    rowNumber += 1;
    const pending = onRow(row, rowNumber);
    if (pending !== undefined) await pending;
  }
  return hash.digest('hex');
}

const HOLDS_OTHER_ROWS = 'row_holds_other_rows';

/**
 * Why the values of a row cannot be trusted, or null.
 *
 * A value may run over several lines. One that took in the rows after it because
 * a quotation mark was never closed holds an address or a page, or as many
 * commas as a row has, or leaves the row with values beyond the last column. One
 * word with a line break beside it is only an untidy address or page.
 *
 * Spreadsheets leave off empty values at the end of a row, so a short row is
 * read as if they were there. It is not trusted when it is half of a row cut in
 * two, or ends before the email column.
 */
function damage(row: DelimitedRow): string | null {
  const commasPerRow = CONTACT_FILE_COLUMNS.length - 1;
  if (
    row.multiline.length > 0 &&
    (row.surplus ||
      row.multiline.some(
        (value) =>
          !/^\s*[^\s,]+\s*$/.test(value) &&
          (/@|:\/\//.test(value) || value.split(',').length > commasPerRow),
      ))
  )
    return HOLDS_OTHER_ROWS;
  if (row.surplus) return 'more_values_than_columns';
  return row.half || !('email' in row.values) ? 'fewer_values_than_columns' : null;
}

function lineBreaks(row: DelimitedRow): number {
  return row.multiline.reduce((total, value) => total + value.split('\n').length - 1, 0);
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
