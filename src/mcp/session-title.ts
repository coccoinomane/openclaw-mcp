import type { OpenClawGateway } from '../openclaw/gateway.js';
import type { ConversationContext } from './conversation.js';

export const titleParameter = {
  type: 'string',
  description:
    'For a new session, provide a short descriptive title without the client prefix or sensitive data. Defaults to the first words of the message. Omit on follow-ups.',
};

function clean(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
}

export function sessionTitle(
  context: ConversationContext,
  title: string | undefined,
  message: string
) {
  const client = Array.from(clean(context.clientName ?? '').replace(/[()]/g, '') || 'unknown')
    .slice(0, 32)
    .join('');
  const prefix = 'MCP sessione (' + client + ') - ';
  const source = clean(title ?? '') || clean(message).split(' ', 10).join(' ');
  const summary =
    /(?:password|secret|token|api[_ -]?key|bearer|private key|https?:\/\/|[\w-]{25,}|\S+@\S+|\S+=\S+)/i.test(
      source
    )
      ? 'Richiesta riservata'
      : source;
  return (
    prefix +
    Array.from(summary || 'Nuova conversazione')
      .slice(0, Math.min(96, 128 - prefix.length))
      .join('')
  );
}

export async function nameNewSession(
  gateway: OpenClawGateway,
  key: string,
  context: ConversationContext,
  title: string | undefined,
  message: string
) {
  try {
    const label = sessionTitle(context, title, message);
    try {
      await gateway.setSessionTitle(key, label);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('label already in use')) throw error;
      await gateway.setSessionTitle(key, label + ' (' + key.slice(-8) + ')');
    }
  } catch {
    console.warn('Could not set MCP session title; continuing chat.');
  }
}
