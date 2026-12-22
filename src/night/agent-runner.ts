import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runAgent, type ModelProvider } from '@future-agi/omega-core';
import { describeError } from '../util/text.ts';
import type { EventLog } from './events.ts';
import { growingWait, isTransientText } from './transient.ts';

export type AgentName = 'mapper' | 'planner' | 'fix-manager' | 'reporter';

export const PROMPTS_DIR = path.resolve(import.meta.dirname, '../../prompts');

export interface AgentRunnerOptions {
  provider: ModelProvider;
  events: EventLog;
  waitMs: number;
  maxWaits: number;
  sleep: (ms: number) => Promise<void>;
  promptsDir?: string;
}

function chainText(error: unknown): string {
  const parts: string[] = [];
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 5; depth += 1) {
    parts.push(current instanceof Error ? `${current.name} ${current.message}` : typeof current === 'string' ? current : '');
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join(' ');
}

function outputText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: unknown) => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/** Runs one Omega agent per call. A usage limit saves nothing new (steps are recorded), waits and retries. */
export class AgentRunner {
  private readonly options: AgentRunnerOptions;

  constructor(options: AgentRunnerOptions) {
    this.options = options;
  }

  async run(name: AgentName, job: string, input: string): Promise<string> {
    const { provider, events } = this.options;
    const instructions = await readFile(path.join(this.options.promptsDir ?? PROMPTS_DIR, `${name}.md`), 'utf8');
    for (let waits = 0; ; waits += 1) {
      events.append({ job, agent: name, event: 'agent-call', result: { inputChars: input.length } });
      try {
        const output = await runAgent({ id: name, name, instructions, model: provider.id, tools: [] }, input, {
          providers: [provider],
        });
        const text = outputText(output.content);
        events.append({ job, agent: name, event: 'agent-reply', result: { chars: text.length, text: text.slice(0, 400) } });
        return text;
      } catch (error) {
        const text = chainText(error);
        if (!isTransientText(text) || waits >= this.options.maxWaits) {
          events.append({ job, agent: name, event: 'agent-failed', result: { error: describeError(error) } });
          throw error;
        }
        // A usage limit or a dropped connection: wait, longer each time, and ask again.
        const waitMs = growingWait(this.options.waitMs, waits);
        events.append({ job, agent: name, event: 'usage-limit', result: { waitMs, wait: waits + 1, reason: describeError(error) } });
        await this.options.sleep(waitMs);
      }
    }
  }
}
