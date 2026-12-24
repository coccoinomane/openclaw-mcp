import { titleParameter, nameNewSession } from '../session-title.js';
import { conversationOutput } from './conversation-output.js';
import { modelParameter, checkModel } from '../../openclaw/models.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { OpenClawGateway } from '../../openclaw/gateway.js';
import {
  successResponse,
  errorResponse,
  withConversation,
  type ToolResponse,
} from '../../utils/response-helpers.js';
import { validateInputIsObject, validateMessage, validateId } from '../../utils/validation.js';
import {
  createConversationKey,
  resolveConversation,
  type ConversationContext,
} from '../conversation.js';

export const openclawChatTool: Tool = {
  name: 'openclaw_chat',
  outputSchema: conversationOutput,
  description:
    'Send a message to OpenClaw and get a response. Save the returned session_key and agent_id (when present) and reuse them for follow-up turns. Omitting session_key starts a new conversation. The key is returned in structuredContent and an additional text block, including on Gateway errors; errors may follow accepted work, so do not automatically resend.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      model: modelParameter,
      title: titleParameter,
      message: {
        type: 'string',
        description: 'The message to send to OpenClaw',
      },
      session_key: {
        type: 'string',
        description: 'Gateway conversation key from a previous chat; omit for a new conversation.',
      },
      agent_id: { type: 'string', description: 'Configured agent ID from openclaw_agents.' },
    },
    required: ['message'],
  },
};

export async function handleOpenclawChat(
  gateway: OpenClawGateway,
  input: unknown,
  context: ConversationContext = {}
): Promise<ToolResponse> {
  if (!validateInputIsObject(input)) {
    return errorResponse('Invalid input: expected an object');
  }
  if (
    Object.keys(input).some(
      (key) => !Object.prototype.hasOwnProperty.call(openclawChatTool.inputSchema.properties, key)
    )
  ) {
    return errorResponse('Unknown argument');
  }

  const msgResult = validateMessage(input.message);
  if (msgResult.valid === false) {
    return errorResponse(msgResult.error);
  }

  if (
    input.title !== undefined &&
    (typeof input.title !== 'string' || input.session_key !== undefined)
  )
    return errorResponse('title must be a string for a new session only; omit it on follow-ups');
  let sessionId: string | undefined;
  if (input.session_key !== undefined) {
    const sidResult = validateId(input.session_key, 'session_key');
    if (sidResult.valid === false) {
      return errorResponse(sidResult.error);
    }
    sessionId = sidResult.value;
  }

  let resolvedConversation = false;
  let agentId: string | undefined;
  try {
    checkModel(input.model);
    if (input.model !== undefined && sessionId !== undefined)
      throw new Error('model can only be selected when starting a new session; omit session_key');
    const resolved = await resolveConversation(gateway, input.agent_id, sessionId);
    const { client } = resolved;
    agentId = resolved.agentId;
    if (input.model !== undefined && !agentId)
      throw new Error('Select an agent_id from openclaw_agents before choosing a model');
    resolvedConversation = true;
    sessionId ??= createConversationKey(context, agentId);
    if (input.model !== undefined) await gateway.selectModel(sessionId, input.model);
    if (input.session_key === undefined)
      await nameNewSession(
        gateway,
        sessionId,
        context,
        typeof input.title === 'string' ? input.title : undefined,
        msgResult.value
      );
    const response = await client.chat(msgResult.value, sessionId);
    return withConversation(successResponse(response.response), sessionId, agentId);
  } catch (error) {
    const response = errorResponse(
      error instanceof Error ? error.message : 'Failed to chat with OpenClaw'
    );
    return sessionId && resolvedConversation
      ? withConversation(response, sessionId, agentId)
      : response;
  }
}
