import { describe, expect, it } from 'vitest';
import {
  HIGH_BROADCAST_SEND_MPS,
  isHighBroadcastSpeed,
  messagesAfterStop,
  sendDuration,
} from './broadcast-limits';

describe('isHighBroadcastSpeed', () => {
  it('warns only above 10 messages per second', () => {
    expect(HIGH_BROADCAST_SEND_MPS).toBe(10);
    expect(isHighBroadcastSpeed(2)).toBe(false);
    expect(isHighBroadcastSpeed(10)).toBe(false);
    expect(isHighBroadcastSpeed(11)).toBe(true);
    expect(isHighBroadcastSpeed(1000)).toBe(true);
  });

  it('ignores a value that is not a number', () => {
    expect(isHighBroadcastSpeed(Number.NaN)).toBe(false);
  });
});

describe('messagesAfterStop', () => {
  it('is about four seconds of sending', () => {
    expect(messagesAfterStop(30)).toBe(120);
    expect(messagesAfterStop(11)).toBe(44);
  });

  it('counts at most 2,000 messages already on their way', () => {
    expect(messagesAfterStop(1000)).toBe(2000 + 2000);
  });
});

describe('sendDuration', () => {
  it('gives seconds under two minutes', () => {
    expect(sendDuration(1000, 30)).toEqual({ unit: 'seconds', value: 34 });
    expect(sendDuration(1000, 10)).toEqual({ unit: 'seconds', value: 100 });
    expect(sendDuration(3, 50)).toEqual({ unit: 'seconds', value: 1 });
  });

  it('gives whole minutes from two minutes up', () => {
    expect(sendDuration(1000, 2)).toEqual({ unit: 'minutes', value: 9 });
    expect(sendDuration(10_000, 80)).toEqual({ unit: 'minutes', value: 3 });
  });
});
