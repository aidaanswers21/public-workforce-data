import {
  applyDataBoundary,
  classifyEmail,
  collapseWhitespace,
  isOrganizationLabel,
  isPersonalEmailDomain,
  isSyntacticallyValidEmail,
  normalizeOrganizationName,
  normalizePhone,
  normalizeUnitName,
  parsePersonName,
  type SourcePolicyRegistry,
} from '@public-workforce/core';
import type {
  DirectoryVocabulary,
  EmailClassification,
  EmailValidationStatus,
} from '@public-workforce/shared-types';

/** The header a supplied contact file has to have, in any order. */
export const CONTACT_FILE_COLUMNS = [
  'state',
  'vertical',
  'organization',
  'location',
  'unit',
  'first_name',
  'last_name',
  'name',
  'title',
  'email',
  'quality',
  'result',
  'free',
  'role',
  'phone',
  'source_url',
  'name_source',
] as const;

/** What a file's own label for a kind of employer means in the taxonomy. */
export interface EmployerLabel {
  label: string;
  organizationTypeCode: string;
  sectorCode: string;
  governmentLevelCode: string | null;
}

export interface PublishedName {
  full: string;
  prefix: string | null;
  first: string | null;
  middle: string | null;
  last: string | null;
  suffix: string | null;
}

export interface PreparedAddress {
  published: string;
  normalized: string;
  domain: string;
  classification: EmailClassification;
  status: EmailValidationStatus;
  raw: { quality: string | null; free: boolean | null; role: boolean | null };
}

/** What a file says about a mailbox. Of a row set aside only bad news counts. */
export type AddressCheck = Pick<PreparedAddress, 'normalized' | 'domain' | 'status' | 'raw'>;

export interface PreparedRow {
  rowNumber: number;
  /** An office row has an address and no person behind it. */
  kind: 'person' | 'office';
  stateCode: string;
  employer: EmployerLabel;
  organizationName: string;
  organizationNameNormalized: string;
  city: string | null;
  unit: { name: string; nameNormalized: string; sourceValue: string } | null;
  /** Null when the file worked the name out instead of reading it on a page. */
  name: PublishedName | null;
  nameSource: string | null;
  /** The name the file worked out. Only ever compared, never stored. */
  workedOutName: PublishedName | null;
  title: string | null;
  address: PreparedAddress | null;
  phone: { value: string; valueNormalized: string; sourceValue: string } | null;
  sourcePageUrl: string;
  /** What the file said, including how the supplier got the page. */
  sourcePagePublished: string;
  /** Optional values left out, by reason. The rest of the row is kept. */
  dropped: string[];
}

export type RowOutcome =
  | { outcome: 'prepared'; row: PreparedRow }
  | { outcome: 'skipped_without_email' }
  | { outcome: 'rejected'; reason: string; check: AddressCheck | null };

export interface RowContext {
  labels: ReadonlyMap<string, EmployerLabel>;
  /** Two letter code by lower case code and by lower case full name. */
  states: ReadonlyMap<string, string>;
  vocabulary: Pick<
    DirectoryVocabulary,
    'sharedInboxLocalParts' | 'sharedInboxPrefixes' | 'organizationLabelWords'
  >;
  policies: SourcePolicyRegistry;
  includeWithoutEmail: boolean;
}

/** The only name sources that mean somebody read the name on a page. */
const PUBLISHED_NAME_SOURCES = new Set(['', 'name-split']);
const OFFICE_NAME_SOURCE = 'department-label';

/**
 * Longest value stored, in bytes. Names, titles and page addresses are index
 * keys, and an index entry has to fit in a third of a database page.
 */
const MAX_VALUE_BYTES = 1_000;
const MAX_PAGE_ADDRESS_BYTES = 2_000;

const STATUS_BY_RESULT: ReadonlyMap<string, EmailValidationStatus> = new Map([
  ['ok', 'valid'],
  ['catch_all', 'accept_all'],
  ['unknown', 'unknown'],
  ['invalid', 'invalid'],
]);

/**
 * Turn one row of a supplied file into what may be stored, or say why not.
 *
 * Looks at the row alone. Anything that needs the database, such as which
 * organization this is or who already holds the address, is decided later.
 */
export function prepareRow(
  values: Readonly<Record<string, string>>,
  rowNumber: number,
  context: RowContext,
): RowOutcome {
  const value = (column: (typeof CONTACT_FILE_COLUMNS)[number]): string =>
    collapseWhitespace(values[column] ?? '');
  const emailPublished = value('email');
  if (emailPublished.length === 0 && !context.includeWithoutEmail)
    return { outcome: 'skipped_without_email' };
  const free = parseFlag(value('free'));
  const role = parseFlag(value('role'));
  const normalized = emailPublished.toLowerCase();
  const domain = normalized.split('@')[1] ?? '';
  const status = STATUS_BY_RESULT.get(value('result').toLowerCase());
  const problem = valueProblem(values);
  const check: AddressCheck | null =
    status === undefined || !isSyntacticallyValidEmail(normalized)
      ? null
      : {
          normalized,
          domain,
          status,
          raw: { quality: problem === null ? value('quality') || null : null, free, role },
        };
  const reject = (reason: string): RowOutcome => ({ outcome: 'rejected', reason, check });
  if (problem !== null) return reject(problem);

  const stateCode = context.states.get(value('state').toLowerCase());
  if (stateCode === undefined) return reject('state_not_recognized');
  const employer = context.labels.get(value('vertical').toLowerCase());
  if (employer === undefined) return reject('unknown_vertical_label');
  const organizationName = value('organization');
  const organizationNameNormalized = normalizeOrganizationName(organizationName, []);
  if (organizationNameNormalized.length === 0) return reject('organization_missing');

  const sourcePagePublished = value('source_url');
  const sourcePageUrl = pageAddress(sourcePagePublished);
  if (!isWebPage(sourcePageUrl)) return reject('source_page_missing_or_not_a_web_address');
  if (context.policies.evaluate(sourcePageUrl).status === 'prohibited')
    return reject('source_page_prohibited_by_policy');

  if (free === null || role === null) return reject('flag_not_understood');

  const dropped: string[] = [];
  const nameSource = value('name_source');
  const namePublished = value('name') || [value('first_name'), value('last_name')].join(' ').trim();
  const isOffice =
    role ||
    nameSource.toLowerCase() === OFFICE_NAME_SOURCE ||
    (namePublished.length > 0 &&
      isOrganizationLabel(namePublished, context.vocabulary.organizationLabelWords));

  const bounded = applyDataBoundary({
    full_name_published: namePublished,
    title_published: value('title'),
    department_published: value('unit'),
    organization_published: organizationName,
    phone_published: value('phone'),
  }).allowed;
  if (bounded['organization_published'] === undefined)
    return reject('organization_outside_data_boundary');
  if (namePublished.length > 0 && bounded['full_name_published'] === undefined)
    return reject('name_outside_data_boundary');
  for (const [field, column] of [
    ['title_published', 'title'],
    ['department_published', 'unit'],
    ['phone_published', 'phone'],
  ] as const)
    if (value(column).length > 0 && bounded[field] === undefined)
      dropped.push(`${column}_outside_data_boundary`);

  const givenName =
    !isOffice && namePublished.length > 0
      ? publishedName(namePublished, value('first_name'), value('last_name'))
      : null;
  const name = PUBLISHED_NAME_SOURCES.has(nameSource.toLowerCase()) ? givenName : null;

  let address: PreparedAddress | null = null;
  if (emailPublished.length > 0) {
    if (!isSyntacticallyValidEmail(normalized)) return reject('email_not_an_address');
    if (free || isPersonalEmailDomain(domain)) return reject('personal_mail_domain');
    if (status === undefined) return reject('verification_result_not_understood');
    const classification = isOffice
      ? 'general_inbox'
      : classifyEmail({
          address: normalized,
          obfuscation: 'none',
          origin: 'observed',
          personName:
            name === null
              ? null
              : { firstName: name.first, middleName: name.middle, lastName: name.last },
          sharedInbox: {
            localParts: context.vocabulary.sharedInboxLocalParts,
            prefixes: context.vocabulary.sharedInboxPrefixes,
          },
        }).classification;
    address = {
      published: emailPublished,
      normalized,
      domain,
      classification,
      status,
      raw: { quality: value('quality') || null, free, role },
    };
  } else if (isOffice) {
    return reject('office_without_email');
  } else if (name === null) {
    return reject('no_email_and_no_published_name');
  }

  const unitValue = bounded['department_published'];
  const unitName = unitValue === undefined ? '' : normalizeUnitName(unitValue);
  const unitNormalized = unitName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  const phoneValue = bounded['phone_published'];
  const phone = phoneValue === undefined ? null : normalizePhone(phoneValue);
  if (phoneValue !== undefined && phone === null) dropped.push('phone_not_usable');
  if (isOffice && phone !== null) dropped.push('office_phone_not_stored');

  return {
    outcome: 'prepared',
    row: {
      rowNumber,
      kind: isOffice ? 'office' : 'person',
      stateCode,
      employer,
      organizationName,
      organizationNameNormalized,
      city: value('location') || null,
      unit:
        unitValue === undefined || unitNormalized.length === 0
          ? null
          : { name: unitName, nameNormalized: unitNormalized, sourceValue: unitValue },
      name,
      nameSource: nameSource || null,
      workedOutName: name === null ? givenName : null,
      title: bounded['title_published'] ?? null,
      address,
      phone:
        phone === null || phoneValue === undefined || isOffice
          ? null
          : {
              value: phone,
              valueNormalized: phone.replace(/\D/g, ''),
              sourceValue: phoneValue,
            },
      sourcePageUrl,
      sourcePagePublished,
      dropped,
    },
  };
}

/** Why a row holds something the database cannot, or null. */
function valueProblem(values: Readonly<Record<string, string>>): string | null {
  for (const column of CONTACT_FILE_COLUMNS) {
    const text = values[column] ?? '';
    if (text.includes('\u0000')) return 'value_cannot_be_stored';
    const limit = column === 'source_url' ? MAX_PAGE_ADDRESS_BYTES : MAX_VALUE_BYTES;
    // Four bytes is the longest a character gets, so most values need no count.
    if (text.length * 4 > limit && Buffer.byteLength(text) > limit) return 'value_too_long';
  }
  return null;
}

/** The file's own split wins. Our parser only adds what the split cannot hold. */
function publishedName(full: string, first: string, last: string): PublishedName {
  const parsed = parsePersonName(full);
  if (first.length === 0 && last.length === 0)
    return {
      full,
      prefix: parsed.prefix,
      first: parsed.firstName,
      middle: parsed.middleName,
      last: parsed.lastName,
      suffix: parsed.suffix,
    };
  const same = (a: string, b: string | null): boolean => a.toLowerCase() === b?.toLowerCase();
  const agrees = same(first, parsed.firstName) && same(last, parsed.lastName);
  return {
    full,
    prefix: agrees ? parsed.prefix : null,
    first: agrees ? parsed.firstName : first || null,
    middle: agrees ? parsed.middleName : null,
    last: agrees ? parsed.lastName : last || null,
    suffix: agrees ? parsed.suffix : null,
  };
}

function parseFlag(value: string): boolean | null {
  const text = value.toLowerCase();
  if (['', 'false', '0', 'no'].includes(text)) return false;
  if (['true', '1', 'yes'].includes(text)) return true;
  return null;
}

/**
 * The page behind a supplier's note on how it got the page.
 *
 * Two notes are known: `live:` and `commoncrawl:<crawl id>:<capture time>:`.
 * Anything else comes back as it was, and is then refused for not being a web
 * address.
 */
function pageAddress(published: string): string {
  const live = /^live:(\S.*)$/.exec(published);
  if (live !== null) return live[1] ?? '';
  const capture = /^commoncrawl:CC-MAIN-\d{4}-\d{2}:(\d{14}):(\S.*)$/.exec(published);
  return capture !== null && isCaptureTime(capture[1] ?? '') ? (capture[2] ?? '') : published;
}

/** Fourteen digits that name a real moment, `YYYYMMDDhhmmss` in UTC. */
function isCaptureTime(digits: string): boolean {
  const iso = digits.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3T$4:$5:$6.000Z');
  const moment = new Date(iso);
  // A day such as 30 February rolls over instead of failing, so compare back.
  return !Number.isNaN(moment.getTime()) && moment.toISOString() === iso;
}

function isWebPage(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.includes('.');
  } catch {
    return false;
  }
}
