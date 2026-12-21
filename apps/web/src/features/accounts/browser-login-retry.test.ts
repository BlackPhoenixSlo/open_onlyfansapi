import { describe, expect, it } from 'vitest';
import { RETRY_AFTER_MS, RETRY_LABEL, retryKey, retryMode, WAITING_MESSAGE } from './browser-login-retry';

describe('retryMode', () => {
  it.each([
    ['typing', 'entering credentials', 'fill'],
    ['typing', null, 'fill'],
    ['typing', 'filling the OnlyFans login again', 'fill'],
    ['typing', WAITING_MESSAGE, 'check'],
    ['challenge', 'solve the challenge in the popup', 'check'],
    ['starting', 'launching browser', null],
    ['otp', 'enter the 2FA code', null],
    ['capturing', 'capturing session', null],
    ['done', 'connected', null],
    ['error', 'login timed out', null],
    ['cancelled', 'cancelled', null],
    [undefined, undefined, null],
  ] as const)('%s / %s → %s', (state, message, mode) => {
    expect(retryMode(state, message)).toBe(mode);
  });

  it('labels each mode like the private app, after 5 s', () => {
    expect(RETRY_LABEL).toEqual({ fill: 'Fill login again', check: 'Check if signed in' });
    expect(RETRY_AFTER_MS).toBe(5_000);
  });
});

describe('retryKey', () => {
  it('changes with the job, the state or the message, so the wait restarts', () => {
    const k = retryKey('job-1', 'typing', 'entering credentials');
    expect(k).not.toBeNull();
    expect(retryKey('job-1', 'typing', 'entering credentials')).toBe(k);
    expect(retryKey('job-2', 'typing', 'entering credentials')).not.toBe(k);
    expect(retryKey('job-1', 'challenge', 'entering credentials')).not.toBe(k);
    expect(retryKey('job-1', 'typing', 'filling the OnlyFans login again')).not.toBe(k);
  });

  it('is null where no retry is offered', () => {
    expect(retryKey('job-1', 'otp', 'enter the 2FA code')).toBeNull();
    expect(retryKey('job-1', undefined, undefined)).toBeNull();
  });
});
