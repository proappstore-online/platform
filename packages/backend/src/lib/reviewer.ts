import type { Env } from '../types.js';
import { timingSafeEqual } from './bytes.js';

/** Deliberately not a general password provider or an arbitrary user-id mapping. */
export const REVIEWERS = {
  'apple-review': { id: 'review:apple', name: 'Apple Review' },
  'google-review': { id: 'review:google', name: 'Google Play Review' },
} as const;
export type ReviewerName = keyof typeof REVIEWERS;
export const REVIEWER_ITERATIONS = 100_000; // Workers WebCrypto ceiling; generated passwords have 256 random bits.
export const REVIEW_MODE_COOKIE = '__Host-pas_review_mode';

interface Credential {
  salt: string;
  hash: string;
  enabled: boolean;
}

/** Fail closed, including malformed configuration. Passwords never reach this Worker secret. */
export function reviewerCredentials(env: Pick<Env, 'REVIEWER_ACCOUNTS'>) {
  const result: Partial<Record<ReviewerName, Credential>> = {};
  try {
    const value = JSON.parse(env.REVIEWER_ACCOUNTS ?? '{}');
    for (const name of Object.keys(REVIEWERS) as ReviewerName[]) {
      const entry = value?.[name];
      if (
        entry?.enabled === true &&
        typeof entry.salt === 'string' &&
        /^[a-f0-9]{64}$/.test(entry.salt) &&
        typeof entry.hash === 'string' &&
        /^[a-f0-9]{64}$/.test(entry.hash)
      )
        result[name] = entry;
    }
  } catch {
    /* unavailable until explicitly provisioned */
  }
  return result;
}

/** Disabling a review identity also rejects its existing sessions and native device credentials. */
export function reviewerAccessAllowed(userId: string, env: Pick<Env, 'REVIEWER_ACCOUNTS'>) {
  if (!userId.startsWith('review:')) return true;
  const credentials = reviewerCredentials(env);
  return (Object.keys(REVIEWERS) as ReviewerName[]).some(
    (name) => REVIEWERS[name].id === userId && credentials[name],
  );
}

export async function reviewerPasswordHash(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bytes = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: REVIEWER_ITERATIONS,
      salt: Uint8Array.from(salt.match(/../g) ?? [], (part) => Number.parseInt(part, 16)),
    },
    key,
    256,
  );
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyReviewerPassword(env: Pick<Env, 'REVIEWER_ACCOUNTS'>, username: string, password: string) {
  if (password.length < 32 || password.length > 128) return null;
  const credentials = reviewerCredentials(env);
  const name = Object.hasOwn(REVIEWERS, username) ? (username as ReviewerName) : null;
  const entry = name ? credentials[name] : undefined;
  // Same KDF work for a valid-length password, including unknown/disabled usernames.
  const hash = await reviewerPasswordHash(password, entry?.salt ?? '0'.repeat(64));
  const enc = new TextEncoder();
  return name && entry && timingSafeEqual(enc.encode(hash), enc.encode(entry.hash)) ? REVIEWERS[name] : null;
}
