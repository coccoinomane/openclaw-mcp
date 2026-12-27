import { describe, it, expect, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../server/tools-registration.js';
import { OpenClawGateway } from '../../openclaw/gateway.js';
import { handleHistory } from '../../mcp/tools/session-history.js';
const key = 'agent:main:discord:channel:123';
const args = { agent_id: 'main', session_key: key };
const ms = Date.parse('2026-12-27T15:43:00Z');
const row = (n: number, role = 'assistant') => ({
  role,
  timestamp: ms + n * 1000,
  content: [
    { type: 'thinking', text: 'private' },
    { type: 'text', text: 'msg' + n },
    { type: 'toolCall', text: 'private' },
  ],
  __openclaw: { id: String(n) },
});
function setup() {
  const gateway = new OpenClawGateway({ url: 'http://127.0.0.1:1', defaultAgentId: 'main' });
  vi.spyOn(gateway, 'listAgents').mockResolvedValue([{ agentId: 'main', isDefault: true }]);
  const page = vi
    .spyOn(gateway, 'historyPage')
    .mockResolvedValue({ sessionKey: key, messages: [row(0, 'user'), row(1), row(2)] });
  const read = (input = {}, routes = [key]) =>
    handleHistory(gateway, { ...args, ...input }, routes);
  return { gateway, page, read };
}
describe('session history', () => {
  it('advertises only the requested read tool when configured and validates arguments', async () => {
    const { gateway } = setup();
    for (const enabled of [false, true]) {
      const server = createMcpServer({
        gateway,
        serverName: 'test',
        serverVersion: '1',
        historyRoutes: enabled ? [key] : [],
      });
      const client = new Client({ name: 'history', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await server.connect(a);
        await client.connect(b);
        const names = (await client.listTools()).tools
          .map((t) => t.name)
          .filter((n) => n.includes('session'));
        expect(names).toEqual(enabled ? ['openclaw_session_history'] : []);
        if (enabled) {
          const name = names[0];
          const r = await client.callTool({ name, arguments: { session_key: key, role: 'user' } });
          expect((r.structuredContent as { messages: unknown[] })?.messages).toEqual([
            expect.objectContaining({ text: 'msg0' }),
          ]);
          for (const bad of [
            { role: 'system' },
            { after: 'yesterday' },
            { limit: 101 },
            { include_tools: true },
          ])
            expect((await client.callTool({ name, arguments: { ...args, ...bad } })).isError).toBe(
              true
            );
        }
      } finally {
        await client.close();
        await server.close();
      }
    }
  });
  it('filters by exclusive dates with offsets and excludes hidden and tool content', async () => {
    const { read, page } = setup();
    page.mockResolvedValue({
      sessionKey: key,
      messages: [
        row(0),
        row(1),
        row(2),
        row(1, 'toolResult'),
        row(1, 'system'),
        { ...row(1), display: false },
      ],
    });
    const r = await read({ after: '2026-12-27T16:43:00+01:00', before: '2026-12-27T15:43:02Z' });
    expect(r.structuredContent?.messages).toEqual([
      { role: 'assistant', timestamp: '2026-12-27T15:43:01.000Z', message_id: '1', text: 'msg1' },
    ]);
    expect(JSON.stringify(r)).not.toContain('private');
  });
  it('follows older pages, returning each message once in chronological order', async () => {
    const { read, page } = setup();
    page.mockImplementation(async (p) => ({
      sessionKey: key,
      messages: p.cursor ? [row(0), row(1)] : [row(2), row(3), row(4)],
      olderCursor: p.cursor ? undefined : 'older',
    }));
    let cursor;
    for (const ids of [['3', '4'], ['1', '2'], ['0']]) {
      const r = await read({ limit: 2, cursor });
      expect((r.structuredContent?.messages as any[]).map((m) => m.message_id)).toEqual(ids);
      cursor = r.structuredContent?.next_cursor;
    }
    expect(cursor).toBeUndefined();
  });
  it('rejects invalid dates, selectors, out-of-scope keys and changed cursor filters before reading', async () => {
    const { read, page } = setup();
    const cursor = (await read({ limit: 1 })).structuredContent?.next_cursor;
    page.mockClear();
    for (const bad of [
      { before: '2026-02-30T00:00:00Z' },
      { agent_id: 'ops' },
      { session_key: key + '9' },
      { cursor, role: 'user' },
      { cursor: 'invalid' },
      { before: '2026-01-01T00:00Z', after: '2026-01-02T00:00Z' },
    ])
      expect((await read(bad)).isError).toBe(true);
    expect(page).not.toHaveBeenCalled();
    expect((await read({}, ['agent:main:discord:channel:*'])).isError).not.toBe(true);
  });
  it('fails closed on reset or session mismatch', async () => {
    const { read, page } = setup();
    for (const patch of [{ windowReset: true }, { sessionKey: 'other' }]) {
      page.mockResolvedValue({ sessionKey: key, messages: [row(1)], ...patch });
      expect((await read()).isError).toBe(true);
    }
  });
  it('continues across sparse pages without exposing tool output', async () => {
    const { read, page } = setup();
    page.mockImplementation(async (p) => ({
      sessionKey: key,
      olderCursor: String(Number(p.cursor || 0) + 1),
      messages: [row(0, 'toolResult')],
    }));
    expect((await read()).structuredContent).toMatchObject({
      messages: [],
      has_more: true,
      next_cursor: expect.any(String),
    });
    expect(page).toHaveBeenCalledTimes(4);
  });
});
