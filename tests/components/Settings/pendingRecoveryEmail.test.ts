import { describe, expect, it } from 'vitest';
import {
  offerRecoveryPrefill,
  peekRecoveryPrefill,
  subscribeRecoveryPrefill,
} from '../../../src/renderer/components/Settings/pendingRecoveryEmail';

describe('pendingRecoveryEmail', () => {
  it('replays an email stashed before subscribe to the listener, off the subscribe call', async () => {
    offerRecoveryPrefill('late@example.com');
    expect(peekRecoveryPrefill()).toBe('late@example.com');
    const received: string[] = [];
    const unsubscribe = subscribeRecoveryPrefill(email => received.push(email));
    expect(received).toEqual([]);
    await Promise.resolve();
    expect(received).toEqual(['late@example.com']);
    expect(peekRecoveryPrefill()).toBeNull();
    unsubscribe();
  });

  it('drops the replay when the subscriber unmounts first', async () => {
    offerRecoveryPrefill('gone@example.com');
    const received: string[] = [];
    const unsubscribe = subscribeRecoveryPrefill(email => received.push(email));
    unsubscribe();
    await Promise.resolve();
    expect(received).toEqual([]);
  });

  it('hands the email straight to a mounted subscriber', () => {
    const received: string[] = [];
    const unsubscribe = subscribeRecoveryPrefill(email => received.push(email));
    offerRecoveryPrefill('live@example.com');
    expect(received).toEqual(['live@example.com']);
    expect(peekRecoveryPrefill()).toBeNull();
    unsubscribe();
  });
});
