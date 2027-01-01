import { describe, expect, it } from 'vitest';
import {
  EMAIL_VALIDATION_STATUSES,
  type SuppressionEntryRecord,
} from '@public-workforce/shared-types';
import { SENDABLE_VALIDATION_STATUSES, sendableReason } from '../email/sendability.js';
import { SuppressionIndex } from '../suppression.js';
import { selectSendableRows, type SendablePersonRow } from './sendable-export.js';

const AT = '2026-12-31T12:00:00.000Z';

const row: SendablePersonRow = {
  emailAddressId: 'e1',
  personId: 'p1',
  address: 'ada@maple.example.org',
  addressNormalized: 'ada@maple.example.org',
  domain: 'maple.example.org',
  classification: 'published',
  validationStatus: 'valid',
  domainBlocksVerification: false,
  firstName: 'Ada',
  lastName: 'Reed',
  titlePublished: null,
  organizationName: 'Maple',
  unitName: null,
  stateCode: 'TX',
  lastContactedAt: null,
  sourcePageUrl: null,
  organizationId: 'o1',
  organizationAncestorIds: ['o0'],
  jurisdictionId: 'j1',
  governmentLevelCode: 'county',
  geographicAreaIds: ['a1', 'a0'],
  sourceDocumentIds: ['d1', 'd2'],
  emailSourceDocumentId: 'd2',
  addressHolderPersonIds: ['p1', 'p2'],
};

function suppressed(entry: Partial<SuppressionEntryRecord>): number {
  const index = SuppressionIndex.fromEntries([
    {
      id: 's1',
      scope: 'email',
      value: 'x',
      personId: null,
      organizationId: null,
      jurisdictionId: null,
      geographicAreaId: null,
      sourceDocumentId: null,
      governmentLevelCode: null,
      exportPurpose: null,
      reason: 'asked',
      source: 'opt_out_request',
      effectiveAt: '2026-01-01T00:00:00.000Z',
      expiresAt: null,
      revokedAt: null,
      revokedReason: null,
      createdBy: 'operator',
      createdAt: '2026-01-01T00:00:00.000Z',
      ...entry,
    },
  ]);
  const result = selectSendableRows({ rows: [row], suppression: index, at: AT, purpose: 'use' });
  expect(result.allowed.length + result.suppressedCount).toBe(1);
  return result.suppressedCount;
}

describe('what makes an address sendable', () => {
  it('is its own valid result, or an inconclusive one under a domain verdict', () => {
    const allowed = (blocked: boolean) =>
      EMAIL_VALIDATION_STATUSES.filter((status) => sendableReason(status, blocked) !== null);
    expect(allowed(false)).toEqual(['valid']);
    expect([...allowed(true)].sort()).toEqual([...SENDABLE_VALIDATION_STATUSES].sort());
    expect([...SENDABLE_VALIDATION_STATUSES].sort()).toEqual(['accept_all', 'unknown', 'valid']);
  });
});

describe('the in-memory check before a sendable row is written', () => {
  it.each<[string, Partial<SuppressionEntryRecord>]>([
    ['the address', { scope: 'email', value: 'ada@maple.example.org' }],
    ['a parent domain', { scope: 'domain', value: 'example.org' }],
    ['the person', { scope: 'person', personId: 'p1' }],
    ['somebody else at the same address', { scope: 'person', personId: 'p2' }],
    ['the organization', { scope: 'organization', organizationId: 'o1' }],
    ['a body above it', { scope: 'organization_subtree', organizationId: 'o0' }],
    ['the jurisdiction', { scope: 'jurisdiction', jurisdictionId: 'j1' }],
    ['the level', { scope: 'government_level', governmentLevelCode: 'county' }],
    ['an area above it', { scope: 'geographic_area', geographicAreaId: 'a0' }],
    ['the assignment source', { scope: 'source', sourceDocumentId: 'd1' }],
    ['the address source', { scope: 'source', sourceDocumentId: 'd2' }],
    ['the purpose', { scope: 'export_purpose', exportPurpose: 'use' }],
    ['everything', { scope: 'global', value: '*' }],
  ])('honours an opt-out on %s', (_name, entry) => {
    expect(suppressed(entry)).toBe(1);
  });

  it('lets an unrelated, revoked or expired entry through', () => {
    expect(suppressed({ value: 'ben@maple.example.org' })).toBe(0);
    expect(suppressed({ scope: 'global', revokedAt: AT, revokedReason: 'x' })).toBe(0);
    expect(suppressed({ scope: 'global', expiresAt: '2026-02-01T00:00:00.000Z' })).toBe(0);
  });

  it('drops an office address or an unsendable status even if SQL let it past', () => {
    const select = (over: Partial<SendablePersonRow>) =>
      selectSendableRows({
        rows: [{ ...row, ...over }],
        suppression: SuppressionIndex.empty(),
        at: AT,
        purpose: 'use',
      }).allowed.length;
    expect(select({})).toBe(1);
    expect(select({ classification: 'general_inbox' })).toBe(0);
    expect(select({ validationStatus: 'accept_all' })).toBe(0);
    expect(select({ validationStatus: 'risky', domainBlocksVerification: true })).toBe(0);
  });
});
