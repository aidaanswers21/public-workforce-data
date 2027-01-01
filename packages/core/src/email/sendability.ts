import type { EmailValidationStatus } from '@public-workforce/shared-types';

/**
 * When a mail domain counts as blocking verification.
 *
 * The only place these numbers live. Below the minimum, a handful of unknown
 * results is as likely to be a slow server as a policy, so no verdict is made.
 */
export const DOMAIN_VERDICT_MIN_CHECKED_ADDRESSES = 50;
export const DOMAIN_VERDICT_MIN_INCONCLUSIVE_SHARE = 0.9;

/** Results that say nothing about the mailbox itself. */
export const INCONCLUSIVE_VALIDATION_STATUSES = [
  'accept_all',
  'unknown',
] as const satisfies readonly EmailValidationStatus[];

/**
 * Every status an export may ever treat as sendable.
 *
 * `valid` stands on its own. The inconclusive ones count only under a domain
 * verdict. An option may narrow this list and nothing may extend it.
 */
export const SENDABLE_VALIDATION_STATUSES = [
  'valid',
  ...INCONCLUSIVE_VALIDATION_STATUSES,
] as const satisfies readonly EmailValidationStatus[];
export type SendableValidationStatus = (typeof SENDABLE_VALIDATION_STATUSES)[number];

export type SendableReason = 'address_verified' | 'domain_blocks_verification';

export function isSendableValidationStatus(value: string): value is SendableValidationStatus {
  return (SENDABLE_VALIDATION_STATUSES as readonly string[]).includes(value);
}

/**
 * How far a result is from sendable. Higher is worse.
 *
 * Settles two results of the same date, where neither can be called newer.
 */
export function sendabilityRank(status: EmailValidationStatus): number {
  const place = (SENDABLE_VALIDATION_STATUSES as readonly string[]).indexOf(status);
  return place === -1 ? SENDABLE_VALIDATION_STATUSES.length : place;
}

/** Why an address may be used, or null when it may not. */
export function sendableReason(
  status: EmailValidationStatus,
  domainBlocksVerification: boolean,
): SendableReason | null {
  if (status === 'valid') return 'address_verified';
  if (
    domainBlocksVerification &&
    (INCONCLUSIVE_VALIDATION_STATUSES as readonly string[]).includes(status)
  )
    return 'domain_blocks_verification';
  return null;
}
