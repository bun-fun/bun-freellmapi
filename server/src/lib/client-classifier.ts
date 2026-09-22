export const CLIENT_AGENTS = [
  'claude-code',
  'codex',
  'cline',
  'roo',
  'continue',
  'aider',
  'opencode',
  'goose',
  'qwen-code',
  'kilo-code',
  'crush',
  'deepseek-harness',
  'mimo-code',
  'atomcode',
  'openclaw',
  'hermes-agent',
  'cursor',
  'gemini-cli',
  'zed',
  'jetbrains',
  'ollama-client',
  'openai-sdk',
  'anthropic-sdk',
  'unknown',
] as const;

export type ClientAgent = (typeof CLIENT_AGENTS)[number];

function header(req: Request, name: string): string {
  return req.headers.get(name)?.toLowerCase() ?? '';
}

/**
 * Best-effort classifier from stable protocol/header signals first, then UA.
 * Adapted for Bun's native Request (Web API) instead of Express Request.
 */
export function classifyClientAgent(req: Request): ClientAgent {
  const url = new URL(req.url);
  const path = url.pathname.toLowerCase();
  const tokenizedPath = path.replace(/^\/v1\/t\/[^/]+/, '');
  const ua = header(req, 'user-agent');

  if (header(req, 'x-claude-code-session-id')) return 'claude-code';
  if (/claude[- ]?code|\bclaude-cli\b/.test(ua)) return 'claude-code';
  if (/\bcodex\b/.test(ua)) return 'codex';
  if (/qwen[- ]?code|\bqwen-cli\b/.test(ua)) return 'qwen-code';
  if (/gemini[- /]?cli/.test(ua)) return 'gemini-cli';
  if (/kilo[- ]?code|\bkilocode\b/.test(ua)) return 'kilo-code';
  if (/\bcrush(?:\/|\s|$)/.test(ua)) return 'crush';
  // `deepseek-harness/<version> (+https://github.com/deepseek-ai/deepseek-harness)`
  if (/deepseek[- ]?harness|\bdsh\//.test(ua)) return 'deepseek-harness';
  // MiMo Code is an OpenCode derivative and can carry either name in its UA,
  // so it has to be tested before the plain `opencode` rule below.
  if (/mimo[- ]?code|\bmimo\//.test(ua)) return 'mimo-code';
  // `atomcode/<version>`
  if (/\batomcode\b/.test(ua)) return 'atomcode';
  // OpenClaw names itself only through the static provider header our
  // generator writes (`openclaw`); its own `openclaw/<version>` UA is reserved
  // for endpoints it recognises.
  if (/\bopenclaw\b/.test(ua)) return 'openclaw';
  // Hermes Agent likewise only names itself to hosts it knows; the generator's
  // `default_headers` sends `hermes-agent`, and its /v1/models probe sends
  // `hermes-cli/<version>` on its own.
  if (/hermes[- ]?agent|\bhermes-cli\b/.test(ua)) return 'hermes-agent';
  if (/opencode/.test(ua)) return 'opencode';
  if (/\bcline\b/.test(ua)) return 'cline';
  // The Roo Code extension and CLI send `RooCode/<version>`.
  if (/\broo[- /]/.test(ua) || /roo ?code/.test(ua)) return 'roo';
  if (/continue(?:\.dev)?/.test(ua)) return 'continue';
  if (/\baider\b/.test(ua)) return 'aider';
  if (/\bgoose\b/.test(ua)) return 'goose';
  if (/\bcursor\b/.test(ua)) return 'cursor';
  if (/\bzed\b/.test(ua)) return 'zed';
  if (/jetbrains|intellij|pycharm|webstorm/.test(ua)) return 'jetbrains';
  if (/\bollama\b/.test(ua)) return 'ollama-client';
  if (/anthropic|claude-sdk/.test(ua)) return 'anthropic-sdk';
  if (/openai|langchain|litellm/.test(ua)) return 'openai-sdk';

  if (path.startsWith('/v1/responses') || tokenizedPath.startsWith('/responses')) return 'codex';
  if (path.startsWith('/v1beta/')) return 'gemini-cli';
  if (path.startsWith('/v1/messages')) {
    return header(req, 'x-session-id') ? 'claude-code' : 'anthropic-sdk';
  }
  if (tokenizedPath.startsWith('/api/chat')
      || tokenizedPath.startsWith('/api/generate')
      || tokenizedPath.startsWith('/api/tags')) return 'ollama-client';
  return 'unknown';
}
