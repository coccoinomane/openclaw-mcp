import { afterEach, expect, it, vi } from 'vitest';
import { DiscordResponses } from '../../openclaw/discord-responses.js';
const op = 'operation',
  run = 'run',
  owner = 'client';
afterEach(() => {
  vi.useRealTimers();
});
it('retains the full wait payload across Discord-sized boundaries', () => {
  const cache = new DiscordResponses();
  const text = 'abc🌊'.repeat(5000);
  cache.capture(op, run, owner, { runId: run, payloads: [{ text }] });
  expect(cache.get(op, run, owner)).toBe(text);
  expect(cache.get(op, 'other', owner)).toBeUndefined();
  expect(cache.get('other', run, owner)).toBeUndefined();
  expect(cache.get(op, run, 'other')).toBeUndefined();
  expect(new DiscordResponses().get(op, run, owner)).toBeUndefined();
});
it('accepts a visible terminal reply, and expires it after one hour', () => {
  vi.useFakeTimers();
  const cache = new DiscordResponses();
  cache.capture(op, run, owner, {
    runId: run,
    terminalReply: { disposition: 'visible', text: 'final' },
  });
  expect(cache.get(op, run, owner)).toBe('final');
  vi.advanceTimersByTime(3600000);
  expect(cache.get(op, run, owner)).toBeUndefined();
});
it.each(['silent', 'empty'])('does not expose %s terminal replies', (disposition) => {
  const cache = new DiscordResponses();
  cache.capture(op, run, owner, {
    runId: run,
    terminalReply: { disposition },
    payloads: [{ text: 'hidden' }],
  });
  expect(cache.get(op, run, owner)).toBeUndefined();
});
it('rejects mismatched run IDs and oversized text', () => {
  const cache = new DiscordResponses();
  cache.capture(op, run, owner, { runId: 'other', payloads: [{ text: 'wrong' }] });
  expect(cache.get(op, run, owner)).toBeUndefined();
  cache.capture(op, run, owner, { runId: run, payloads: [{ text: 'é'.repeat(262145) }] });
  expect(cache.get(op, run, owner)).toBeUndefined();
});
