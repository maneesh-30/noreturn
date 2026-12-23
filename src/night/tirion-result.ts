import { shortText } from '../util/text.ts';
import { isRecord } from './json.ts';
import { isUsageLimitText } from './providers.ts';
import { isTransientText } from './transient.ts';

export type InterruptionKind = 'usage-limit' | 'connection';

/**
 * What a Tirion run came to: it finished, it was cut off (try again), it really failed, or it ended its own
 * turn without finishing (`unfinished`: its own check or recovery gave up, so the executed checks must decide).
 */
export type TirionResult =
  | { status: 'finished' | 'failed' | 'unfinished'; reason: string }
  | { status: 'interrupted'; reason: string; kind: InterruptionKind };

/** Tirion's documented exit code for a lost connection. */
const CONNECTION_LOST = 75;
const STDOUT_TAIL = 4000;
/** Only the end of the output says why the run stopped; the lines before it are the work. */
const REASON_LINES = 5;
const RECOVERY_MARKER = ['recovery_exhausted'];
const CUT_OFF_MARKERS = ['unknown_stop', 'ended without an explicit completion reason'];
/** The model's own words, its token counts and the record of its work: never searched, never shown as the reason. */
const WORK_KEYS = new Set(['final_text', 'usage', 'tools', 'permissions']);

function parseJson(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (!text.startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function lastNonEmpty(text: string, count: number): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(-count);
}

/** The places where the reason of a stop stands: the JSON without the work, or the last lines of stdout when it is no JSON. */
function stdoutEvidence(stdout: string, json: Record<string, unknown> | undefined): string {
  if (json === undefined) return lastNonEmpty(stdout.slice(-STDOUT_TAIL), REASON_LINES).join('\n');
  return JSON.stringify(Object.fromEntries(Object.entries(json).filter(([key]) => !WORK_KEYS.has(key))));
}

interface Evidence {
  /** Everything in the places where the reason stands. */
  all: string;
  /** The same without the lines that only show a command Tirion ran (`tool: ...`). */
  withoutTools: string;
}

function evidenceOf(stdout: string, stderr: string, json: Record<string, unknown> | undefined): Evidence {
  const own = stdoutEvidence(stdout, json);
  const lines = lastNonEmpty(stderr, REASON_LINES);
  return {
    all: [...lines, own].join('\n'),
    withoutTools: [...lines.filter((line) => !line.startsWith('tool:')), own].join('\n'),
  };
}

/** Words in an outcome that mean the provider or the program broke, not that Tirion ended its own turn. */
const ERROR_WORDS = ['error', 'fail', 'crash', 'abort', 'cancel', 'timeout', 'timed_out', 'denied'];
const DONE_WORDS = new Set(['completed', 'success', 'succeeded']);

function outcomeStatus(json: Record<string, unknown> | undefined): string {
  const outcome = json?.outcome;
  const status = isRecord(outcome) ? outcome.status : outcome;
  return typeof status === 'string' ? status.toLowerCase() : '';
}

/** True when the outcome says Tirion itself ended the turn: it is present and no error. Unclear is false. */
function endedByTirion(json: Record<string, unknown> | undefined): boolean {
  const status = outcomeStatus(json);
  return status !== '' && !DONE_WORDS.has(status) && !ERROR_WORDS.some((word) => status.includes(word));
}

const hasMarker = (text: string, markers: string[]): boolean => {
  const lower = text.toLowerCase();
  return markers.some((marker) => lower.includes(marker));
};

function lastLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .slice(-3)
    .join(' | ');
}

/** From the outcome, the exit classification, the stop reason and the end of stderr. Never from the usage numbers. */
function readableReason(code: number | null, stdout: string, stderr: string, json: Record<string, unknown> | undefined): string {
  const parts = [`Tirion exited with code ${String(code)}`];
  if (json !== undefined) {
    const outcome = isRecord(json.outcome) ? json.outcome.status : json.outcome;
    const incomplete = isRecord(json.outcome) ? json.outcome.incomplete_reason : undefined;
    const named: [string, unknown][] = [['outcome', outcome], ['incomplete reason', incomplete], ['classification', json.exit_classification], ['stop reason', json.stop_reason]];
    for (const [label, value] of named) {
      if (typeof value === 'string' && value !== '') parts.push(`${label} ${value}`);
    }
  }
  const fromStderr = lastLines(stderr);
  if (fromStderr !== '') parts.push(`stderr: ${fromStderr}`);
  else if (json === undefined && lastLines(stdout) !== '') parts.push(`output: ${lastLines(stdout.slice(-STDOUT_TAIL))}`);
  return shortText(parts.join('; '), 400);
}

export function readTirionResult(code: number | null, stdout: string, stderr: string): TirionResult {
  if (code === 0) return { status: 'finished', reason: 'Tirion finished.' };
  const json = parseJson(stdout);
  const reason = readableReason(code, stdout, stderr, json);
  const evidence = evidenceOf(stdout, stderr, json);
  const interrupted = (): TirionResult => ({
    status: 'interrupted',
    reason,
    kind: isUsageLimitText(evidence.withoutTools) ? 'usage-limit' : 'connection',
  });
  // In this order: a lost connection, Tirion's own recovery giving up, a cut-off answer, a transient text.
  if (code === CONNECTION_LOST) return interrupted();
  if (hasMarker(evidence.all, RECOVERY_MARKER)) return { status: 'unfinished', reason };
  if (hasMarker(evidence.all, CUT_OFF_MARKERS) || isTransientText(evidence.withoutTools)) return interrupted();
  return { status: endedByTirion(json) ? 'unfinished' : 'failed', reason };
}
