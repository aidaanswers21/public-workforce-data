import type {
  EmailClassification,
  EmailValidationStatus,
  Timestamp,
  Uuid,
} from '@public-workforce/shared-types';
import { sendableReason, type SendableReason } from '../email/sendability.js';
import type { SuppressionIndex, SuppressionSubject } from '../suppression.js';
import type { CsvColumn } from './csv.js';

/** One candidate for a sendable list, with every fact suppression is checked against. */
export interface SendablePersonRow {
  emailAddressId: Uuid;
  personId: Uuid;
  address: string;
  addressNormalized: string;
  domain: string;
  classification: EmailClassification;
  validationStatus: EmailValidationStatus;
  domainBlocksVerification: boolean;
  firstName: string | null;
  lastName: string | null;
  titlePublished: string | null;
  organizationName: string;
  unitName: string | null;
  stateCode: string;
  lastContactedAt: Timestamp | null;
  sourcePageUrl: string | null;

  organizationId: Uuid;
  organizationAncestorIds: readonly Uuid[];
  jurisdictionId: Uuid | null;
  governmentLevelCode: string | null;
  geographicAreaIds: readonly Uuid[];
  /** The documents behind the address and the assignment. Either may be suppressed. */
  sourceDocumentIds: readonly Uuid[];
  emailSourceDocumentId: Uuid;
  /** Everyone recorded at this address, because one mailbox has one owner. */
  addressHolderPersonIds: readonly Uuid[];
}

export interface SendableSelection {
  allowed: { row: SendablePersonRow; reason: SendableReason }[];
  suppressedCount: number;
}

export const SENDABLE_EXPORT_COLUMNS: readonly CsvColumn<{
  row: SendablePersonRow;
  reason: SendableReason;
}>[] = [
  { header: 'email', value: ({ row }) => row.address },
  { header: 'first_name', value: ({ row }) => row.firstName },
  { header: 'last_name', value: ({ row }) => row.lastName },
  { header: 'title', value: ({ row }) => row.titlePublished },
  { header: 'organization', value: ({ row }) => row.organizationName },
  { header: 'unit', value: ({ row }) => row.unitName },
  { header: 'state', value: ({ row }) => row.stateCode },
  { header: 'email_domain', value: ({ row }) => row.domain },
  { header: 'verification_status', value: ({ row }) => row.validationStatus },
  { header: 'sendable_reason', value: ({ reason }) => reason },
  { header: 'last_contacted_at', value: ({ row }) => row.lastContactedAt },
  { header: 'source_page', value: ({ row }) => row.sourcePageUrl },
];

/** One mailbox can be reached through several people and documents; any of them can stop it. */
function subjectsOf(row: SendablePersonRow, purpose: string): SuppressionSubject[] {
  const base: SuppressionSubject = {
    emailAddress: row.addressNormalized,
    personId: row.personId,
    organizationId: row.organizationId,
    organizationAncestorIds: row.organizationAncestorIds,
    jurisdictionId: row.jurisdictionId,
    governmentLevelCode: row.governmentLevelCode,
    geographicAreaIds: row.geographicAreaIds,
    exportPurpose: purpose,
  };
  return [
    ...row.sourceDocumentIds.map((sourceDocumentId) => ({ ...base, sourceDocumentId })),
    ...row.addressHolderPersonIds.map((personId) => ({ personId })),
  ];
}

/**
 * The in-memory half of suppression for a sendable list.
 *
 * Runs on rows the SQL half already passed, against opt-outs read after those
 * rows were, immediately before they are written.
 */
export function selectSendableRows(input: {
  rows: readonly SendablePersonRow[];
  suppression: SuppressionIndex;
  at: Timestamp;
  purpose: string;
}): SendableSelection {
  const allowed: SendableSelection['allowed'] = [];
  let suppressedCount = 0;
  for (const row of input.rows) {
    if (row.classification !== 'published' && row.classification !== 'decoded_published') continue;
    const reason = sendableReason(row.validationStatus, row.domainBlocksVerification);
    if (reason === null) continue;
    const subjects = subjectsOf(row, input.purpose);
    if (subjects.some((subject) => input.suppression.isSuppressed(subject, input.at))) {
      suppressedCount += 1;
      continue;
    }
    allowed.push({ row, reason });
  }
  return { allowed, suppressedCount };
}
