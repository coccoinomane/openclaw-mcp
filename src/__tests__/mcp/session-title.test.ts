import { it, expect, vi } from 'vitest';
import { sessionTitle } from '../../mcp/session-title.js';
import { handleOpenclawChat } from '../../mcp/tools/chat.js';
import type { OpenClawGateway } from '../../openclaw/gateway.js';
const ctx = { clientName: 'Claude Code' };
function fixture() {
  const chat = vi.fn().mockResolvedValue({ response: 'OK' });
  const setSessionTitle = vi.fn();
  const gateway = {
    resolve: async () => ({ agentId: 'main', client: { chat } }),
    setSessionTitle,
  } as unknown as OpenClawGateway;
  return { gateway, chat, setSessionTitle };
}
it('names a new chat, never a follow-up', async () => {
  const { gateway, setSessionTitle, chat } = fixture();
  const input = { message: 'Hello' };
  await handleOpenclawChat(gateway, { ...input, title: 'Test di prova' }, ctx);
  const key = chat.mock.calls[0][1];
  expect(setSessionTitle).toHaveBeenCalledWith(key, 'MCP sessione (Claude Code) - Test di prova');
  await handleOpenclawChat(gateway, { ...input, session_key: key }, ctx);
  expect(setSessionTitle).toHaveBeenCalledTimes(1);
  expect(chat).toHaveBeenCalledTimes(2);
});
it('uses the first words and survives a rejected patch', async () => {
  const { gateway, setSessionTitle, chat } = fixture();
  setSessionTitle.mockRejectedValueOnce(new Error('offline'));
  await handleOpenclawChat(
    gateway,
    { message: 'Uno due tre quattro cinque sei sette otto nove dieci undici' },
    ctx
  );
  expect(setSessionTitle.mock.calls[0][1]).toBe(
    'MCP sessione (Claude Code) - Uno due tre quattro cinque sei sette otto nove dieci'
  );
  expect(chat).toHaveBeenCalledOnce();
});
it('disambiguates duplicate labels without repeating chat', async () => {
  const { gateway, setSessionTitle, chat } = fixture();
  setSessionTitle.mockRejectedValueOnce(new Error('label already in use: example'));
  await handleOpenclawChat(gateway, { message: 'hello' }, ctx);
  const key = chat.mock.calls[0][1];
  expect(setSessionTitle).toHaveBeenLastCalledWith(
    key,
    'MCP sessione (Claude Code) - hello (' + key.slice(-8) + ')'
  );
  expect(chat).toHaveBeenCalledOnce();
});
it('avoids sensitive previews', () => {
  expect(sessionTitle({}, undefined, 'password=example')).toBe(
    'MCP sessione (unknown) - Richiesta riservata'
  );
});
it('rejects explicit titles on resumed sessions', async () => {
  const { gateway, chat } = fixture();
  expect(
    (
      await handleOpenclawChat(
        gateway,
        { message: 'hi', title: 'new', session_key: 'previous' },
        ctx
      )
    ).isError
  ).toBe(true);
  expect(chat).not.toHaveBeenCalled();
});
