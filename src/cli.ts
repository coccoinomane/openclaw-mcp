import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { DEFAULT_OPENCLAW_URL } from './config/constants.js';

export interface CliArgs {
  openclawUrl: string;
  gatewayToken: string | undefined;
  defaultAgentId: string | undefined;
  agentIsMandatory: boolean;
  transport: 'stdio' | 'http' | 'sse';
  port: number;
  host: string;
  timeout: number;
  debug: boolean;
  authEnabled: boolean;
  clientId: string | undefined;
  clientSecret: string | undefined;
  issuerUrl: string | undefined;
  redirectUris: string[] | undefined;
  allowDcr: boolean;
  oauthStateDir: string | undefined;
  trustProxy: string | undefined;
}

export function parseArguments(version: string): CliArgs {
  const argv = yargs(hideBin(process.argv))
    .version(version)
    .option('openclaw-url', {
      alias: 'u',
      type: 'string',
      description: 'OpenClaw gateway URL',
      default: process.env.OPENCLAW_URL || DEFAULT_OPENCLAW_URL,
    })
    .option('gateway-token', {
      type: 'string',
      description: 'Bearer token for OpenClaw gateway authentication',
      default: process.env.OPENCLAW_GATEWAY_TOKEN || undefined,
    })
    .option('default-agent-id', {
      type: 'string',
      default: process.env.OPENCLAW_DEFAULT_AGENT_ID,
      description: 'Default agent when agent_id is optional',
    })
    .option('agent-is-mandatory', {
      type: 'boolean',
      default: process.env.OPENCLAW_AGENT_IS_MANDATORY === 'true',
      description: 'Require agent_id on every agent-scoped tool',
    })
    .option('transport', {
      alias: 't',
      type: 'string',
      choices: ['stdio', 'http', 'sse'] as const,
      description:
        'Transport mode (stdio for local, http for remote; "sse" is a deprecated alias for "http")',
      default: 'stdio',
    })
    .option('port', {
      alias: 'p',
      type: 'number',
      description: 'Port for HTTP server',
      default: parseInt(process.env.PORT || '3000', 10),
    })
    .option('host', {
      type: 'string',
      description: 'Host for HTTP server',
      default: process.env.HOST || '0.0.0.0',
    })
    .option('timeout', {
      type: 'number',
      description: 'Request timeout in milliseconds',
      default: parseInt(process.env.OPENCLAW_TIMEOUT_MS || '120000', 10),
    })
    .option('debug', {
      type: 'boolean',
      description: 'Enable debug logging',
      default: process.env.DEBUG === 'true' || process.env.NODE_ENV === 'development',
    })
    .option('auth', {
      type: 'boolean',
      description: 'Enable OAuth authentication (HTTP mode)',
      default: process.env.AUTH_ENABLED === 'true' || process.env.OAUTH_ENABLED === 'true',
    })
    .option('client-id', {
      type: 'string',
      description: 'MCP OAuth client ID',
      default: process.env.MCP_CLIENT_ID || undefined,
    })
    .option('client-secret', {
      type: 'string',
      description: 'MCP OAuth client secret',
      default: process.env.MCP_CLIENT_SECRET || undefined,
    })
    .option('issuer-url', {
      type: 'string',
      description: 'OAuth issuer URL (for HTTPS behind reverse proxy)',
      default: process.env.MCP_ISSUER_URL || undefined,
    })
    .option('redirect-uris', {
      type: 'string',
      description: 'Allowed OAuth redirect URIs (comma-separated)',
      default: process.env.MCP_REDIRECT_URIS || undefined,
    })
    .option('oauth-state-dir', {
      type: 'string',
      description: 'Absolute private OAuth state directory (default: ~/.openclaw-mcp/oauth)',
      default: process.env.MCP_OAUTH_STATE_DIR,
    })
    .option('allow-dcr', {
      type: 'boolean',
      description:
        'Allow OAuth Dynamic Client Registration (Cursor/Windsurf compatibility, dev-only)',
      default: process.env.MCP_DANGEROUSLY_ALLOW_DCR === 'true',
    })
    .option('trust-proxy', {
      type: 'string',
      description:
        'Express trust proxy setting when behind a reverse proxy (e.g. "1", "true", or a CIDR)',
      default: process.env.TRUST_PROXY || undefined,
    })
    .strict()
    .help()
    .parseSync();

  return {
    openclawUrl: argv['openclaw-url'] as string,
    gatewayToken: argv['gateway-token'] as string | undefined,
    defaultAgentId: argv['default-agent-id'] as string | undefined,
    agentIsMandatory: argv['agent-is-mandatory'],
    transport: argv.transport as 'stdio' | 'http' | 'sse',
    port: argv.port,
    host: argv.host,
    timeout: argv.timeout,
    debug: argv.debug,
    authEnabled: argv.auth,
    clientId: argv['client-id'] as string | undefined,
    clientSecret: argv['client-secret'] as string | undefined,
    issuerUrl: argv['issuer-url'] as string | undefined,
    redirectUris: argv['redirect-uris']
      ? (argv['redirect-uris'] as string)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
    allowDcr: argv['allow-dcr'] as boolean,
    oauthStateDir: argv['oauth-state-dir'] as string | undefined,
    trustProxy: argv['trust-proxy'] as string | undefined,
  };
}
