export const RETRY_AFTER_MS = 5_000;
export type RetryMode = 'fill' | 'check';
export const RETRY_LABEL: Record<RetryMode, string> = {
  fill: 'Fill login again',
  check: 'Check if signed in',
};
/** The upstream's message once the page left the 2FA prompt: the login is already submitted, so only a check fits. */
export const WAITING_MESSAGE = 'waiting for OnlyFans';

/** What a stuck job may be nudged with: `fill` while typing the login, `check` on a challenge or while waiting. */
export function retryMode(state: string | undefined, message: string | null | undefined): RetryMode | null {
  if (state === 'challenge') return 'check';
  if (state === 'typing') return message === WAITING_MESSAGE ? 'check' : 'fill';
  return null;
}

/** Identifies one stretch of the job in the same state and message; the retry shows once it lasts RETRY_AFTER_MS. */
export function retryKey(jobId: string, state: string | undefined, message: string | null | undefined): string | null {
  return retryMode(state, message) ? `${jobId}|${state}|${message ?? ''}` : null;
}
