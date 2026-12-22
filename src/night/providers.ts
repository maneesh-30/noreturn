import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';
import { runCommand } from '../lab/process.ts';
import { shortText } from '../util/text.ts';
import { UsageLimitError } from './errors.ts';
import { isRecord } from './json.ts';
import type { ClaudeProviderSettings, ProviderSettings } from './target.ts';

const USAGE_LIMIT = /usage limit|limit reached|rate limit|quota|too many requests|out of (extra )?usage/i;

export function isUsageLimitText(text: string): boolean {
  return USAGE_LIMIT.test(text);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

export function flattenRequest(request: ModelRequest): string {
  const parts = request.messages.map((message) => `[${message.role}]\n${contentText(message.content)}`);
  return `[agent:${request.agent.id}]\n\n${parts.join('\n\n')}\n`;
}

export interface ClaudeReply {
  text: string;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number };
}

/** Reads `claude -p --output-format json` output. Throws UsageLimitError or a plain Error. */
export function parseClaudeReply(stdout: string, code: number | null): ClaudeReply {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    if (isUsageLimitText(stdout)) throw new UsageLimitError(shortText(stdout));
    throw new Error(`claude gave no JSON (exit ${String(code)}): ${shortText(stdout)}`);
  }
  const reply = Array.isArray(parsed) ? (parsed as unknown[]).at(-1) : parsed;
  if (!isRecord(reply)) throw new Error('claude gave an unexpected JSON reply');
  const text = typeof reply.result === 'string' ? reply.result : '';
  if (reply.is_error === true || code !== 0) {
    if (isUsageLimitText(text)) throw new UsageLimitError(shortText(text));
    throw new Error(`claude reported an error: ${shortText(text) || `exit ${String(code)}`}`);
  }
  const raw = isRecord(reply.usage) ? reply.usage : {};
  const input = typeof raw.input_tokens === 'number' ? raw.input_tokens : 0;
  const output = typeof raw.output_tokens === 'number' ? raw.output_tokens : 0;
  return { text, usage: { inputTokens: input, outputTokens: output, totalTokens: input + output } };
}

/** `claude -p` with no tools, the prompt on stdin, a timeout and one retry. */
export function createClaudeProvider(settings: ClaudeProviderSettings): ModelProvider {
  const args = [
    ...settings.args,
    '-p',
    '--output-format',
    'json',
    '--tools',
    '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--disable-slash-commands',
    ...(settings.model === undefined ? [] : ['--model', settings.model]),
  ];
  return {
    id: 'claude-cli',
    supports: ['text'],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const input = flattenRequest(request);
      let lastError: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const result = await runCommand(settings.command, {
          args,
          input,
          cwd: tmpdir(),
          env: process.env,
          timeoutMs: settings.timeoutMs,
        });
        try {
          if (result.timedOut) throw new Error(`claude did not answer within ${Math.round(settings.timeoutMs / 1000)}s`);
          const reply = parseClaudeReply(result.stdout, result.code);
          return { content: reply.text, ...(reply.usage === undefined ? {} : { usage: reply.usage }) };
        } catch (error) {
          if (error instanceof UsageLimitError) throw error;
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('claude failed');
    },
  };
}

/**
 * Replies from a file, for tests: `{ "planner": ["reply", ...] }`. Each agent walks its list and
 * repeats the last entry. An entry `{ "error": "text" }` throws instead of replying.
 */
export function createScriptedProvider(file: string): ModelProvider {
  const script = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const used = new Map<string, number>();
  return {
    id: 'scripted',
    supports: ['text'],
    generate(request: ModelRequest): Promise<ModelResponse> {
      const entries = script[request.agent.id] ?? script['*'];
      if (!Array.isArray(entries) || entries.length === 0) {
        return Promise.reject(new Error(`no scripted reply for agent "${request.agent.id}"`));
      }
      const index = used.get(request.agent.id) ?? 0;
      used.set(request.agent.id, index + 1);
      const entry: unknown = entries[Math.min(index, entries.length - 1)];
      if (isRecord(entry) && typeof entry.error === 'string') {
        return Promise.reject(isUsageLimitText(entry.error) ? new UsageLimitError(entry.error) : new Error(entry.error));
      }
      return Promise.resolve({ content: typeof entry === 'string' ? entry : JSON.stringify(entry) });
    },
  };
}

export function createProvider(settings: ProviderSettings): ModelProvider {
  return settings.kind === 'scripted' ? createScriptedProvider(settings.script) : createClaudeProvider(settings);
}
