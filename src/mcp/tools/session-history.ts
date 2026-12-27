import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { OpenClawGateway } from '../../openclaw/gateway.js';
import { errorResponse, structuredJsonResponse } from '../../utils/response-helpers.js';
import { validateInputIsObject } from '../../utils/validation.js';

const cursorKey = randomBytes(32);
function signature(scope: string, body: string) {
  return createHmac('sha256', cursorKey).update(scope).update(':').update(body).digest();
}
function encode(scope: string, cursor: string | undefined, anchor: string | undefined) {
  const body = Buffer.from(JSON.stringify([cursor, anchor])).toString('base64url');
  const value = body + '.' + signature(scope, body).toString('base64url');
  if (value.length > 8192) throw new Error('Oversize cursor');
  return value;
}
function decode(scope: string, value: unknown) {
  if (typeof value !== 'string' || value.length > 8192) throw new Error('Invalid cursor');
  const parts = value.split('.');
  if (
    parts.length !== 2 ||
    !timingSafeEqual(signature(scope, parts[0]), Buffer.from(parts[1], 'base64url'))
  )
    throw new Error('Invalid cursor');
  return JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as [
    string | null,
    string | null,
  ];
}
const datePattern =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const dateField = {
  type: 'string',
  pattern: datePattern.source,
  description: 'Exclusive ISO 8601 timestamp with timezone, e.g. 2026-12-27T16:30:00+01:00.',
};
export const historyTool: Tool = {
  name: 'openclaw_session_history',
  description:
    'Read visible text from one allowed session, newest page first, chronological within each page. Repeat the same filters with next_cursor as cursor while has_more, even on an empty page. No system or tool messages.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['session_key'],
    properties: {
      agent_id: {
        type: 'string',
        description: 'Agent owning this session; defaults to the configured agent.',
      },
      session_key: {
        type: 'string',
        minLength: 1,
        maxLength: 512,
        description: 'Full canonical key, e.g. agent:main:discord:channel:123456789012345678.',
      },
      after: dateField,
      before: dateField,
      role: { type: 'string', enum: ['user', 'assistant', 'both'], default: 'both' },
      limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
      cursor: { type: 'string', minLength: 1, maxLength: 8192 },
    },
  },
  outputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['session_key', 'agent_id', 'messages', 'has_more'],
    properties: {
      session_key: { type: 'string' },
      agent_id: { type: 'string' },
      has_more: { type: 'boolean' },
      next_cursor: { type: 'string' },
      messages: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['role', 'timestamp', 'text'],
          properties: {
            role: { type: 'string', enum: ['user', 'assistant'] },
            timestamp: { type: 'string' },
            text: { type: 'string' },
            message_id: { type: 'string' },
            truncated: { type: 'boolean' },
          },
        },
      },
    },
  },
};
function boundary(value: unknown, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !datePattern.test(value)) return NaN;
  const date = value.slice(0, 10);
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(date).toISOString().slice(0, 10) === date ? time : NaN;
}
function visible(row: any, role: string, after: number, before: number) {
  if (
    !row ||
    row.display === false ||
    !['user', 'assistant'].includes(row.role) ||
    (role !== 'both' && role !== row.role)
  )
    return;
  const ms = row.__openclaw?.recordTimestampMs ?? row.timestamp;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8640000000000000 || ms <= after || ms >= before)
    return;
  const body =
    typeof row.content === 'string'
      ? row.content
      : Array.isArray(row.content)
        ? row.content
            .filter((p) => p?.type === 'text' && typeof p.text === 'string' && p.display !== false)
            .map((p) => p.text)
            .join('\n')
        : row.text;
  const truncated = row.__openclaw?.truncated === true;
  if ((typeof body !== 'string' || !body.trim()) && !truncated) return;
  const id = row.__openclaw?.id ?? row.id;
  return {
    role: row.role,
    timestamp: new Date(ms).toISOString(),
    text: typeof body === 'string' ? body : '',
    ...(typeof id === 'string' ? { message_id: id } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}
export async function handleHistory(gateway: OpenClawGateway, input: unknown, routes: string[]) {
  if (!validateInputIsObject(input)) return errorResponse('Invalid history arguments');
  const { session_key: key, agent_id: agentId, role = 'both', limit = 30 } = input;
  if (
    typeof key !== 'string' ||
    typeof agentId !== 'string' ||
    !/^agent:[a-z0-9_-]+:[a-z0-9_.@-]+(?::[a-z0-9_.@-]+)*$/.test(key) ||
    !key.startsWith('agent:' + agentId + ':') ||
    !routes.some(
      (route) => route === key || (route.endsWith(':*') && key.startsWith(route.slice(0, -1)))
    )
  )
    return errorResponse('Session is outside the configured history routes for this agent.');
  const after = boundary(input.after, -Infinity),
    before = boundary(input.before, Infinity);
  if (!(after < before))
    return errorResponse('Use valid ISO 8601 timestamps with after earlier than before.');
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    typeof role !== 'string' ||
    !['user', 'assistant', 'both'].includes(role)
  )
    return errorResponse('Invalid limit or role');
  const scope = JSON.stringify([key, role, after, before]);
  let cursor: string | null = null,
    anchor: string | null = null;
  if (input.cursor !== undefined) {
    try {
      [cursor, anchor] = decode(scope, input.cursor);
    } catch {
      return errorResponse(
        'Invalid or expired cursor. Keep the same session and filters, or restart without a cursor.'
      );
    }
  }
  const messages: NonNullable<ReturnType<typeof visible>>[] = [];
  const seen = new Set<string>();
  let next: string | undefined;
  try {
    for (let page = 0; page < 4; page++) {
      if (cursor) seen.add(cursor);
      const result = await gateway.historyPage({
        sessionKey: key,
        agentId,
        limit: 80,
        maxBytes: 131072,
        maxChars: 100000,
        ...(cursor ? { cursor } : {}),
      });
      if (
        !result ||
        result.windowReset ||
        result.kind === 'reset' ||
        result.kind === 'delta' ||
        !Array.isArray(result.messages) ||
        result.sessionKey !== key
      )
        return errorResponse('History changed or could not be verified. Restart without a cursor.');
      let batch = result.messages
        .map((row: unknown) => visible(row, role, after, before))
        .filter(Boolean) as typeof messages;
      if (anchor) {
        const index = batch.findIndex((m) => m.message_id === anchor);
        if (index < 0) return errorResponse('History changed. Restart without a cursor.');
        batch = batch.slice(0, index);
        anchor = null;
      }
      const remaining = limit - messages.length;
      if (batch.length > remaining) {
        const selected = batch.slice(-remaining);
        if (!selected[0].message_id) throw new Error('Missing anchor');
        messages.unshift(...selected);
        next = encode(scope, cursor, selected[0].message_id);
        break;
      }
      messages.unshift(...batch);
      cursor = result.olderCursor || null;
      if (
        (result.hasMore === true && !cursor) ||
        (cursor && (typeof cursor !== 'string' || seen.has(cursor)))
      )
        return errorResponse('No valid older history cursor. Restart without a cursor.');
      if (!cursor) {
        next = undefined;
        break;
      }
      next = encode(scope, cursor, undefined);
      if (messages.length >= limit) break;
    }
    return structuredJsonResponse({
      session_key: key,
      agent_id: agentId,
      messages,
      has_more: !!next,
      ...(next ? { next_cursor: next } : {}),
    });
  } catch {
    return errorResponse(
      'Gateway history unavailable. Check session access and retry without a cursor.'
    );
  }
}
