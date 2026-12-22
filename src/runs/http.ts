import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CouldNotTestError } from '../errors.ts';
import type { ActionConfig, FormPart, SeedValues } from '../types.ts';
import { describeError, shortText } from '../util/text.ts';
import { fillDeep, fillTemplate, newUniqueValue, UNIQUE_KEY } from './template.ts';

export const REQUEST_TIMEOUT_MS = 30_000;

export interface SentRequest {
  method: string;
  path: string;
  status: number;
  ok: boolean;
  error?: string;
}

/** Builds the multipart body. A file that cannot be read is a lab failure, not a failed request. */
async function buildForm(parts: FormPart[], seed: SeedValues): Promise<FormData> {
  const form = new FormData();
  for (const part of parts) {
    if ('file' in part) {
      let content: Buffer;
      try {
        content = await readFile(part.file);
      } catch (error) {
        throw new CouldNotTestError(`Cannot read the form file "${part.configured}": ${describeError(error)}`);
      }
      const blob = new Blob([content], part.contentType === undefined ? {} : { type: part.contentType });
      form.append(part.name, blob, path.basename(part.file));
    } else if (typeof part.value === 'string') {
      form.append(part.name, fillTemplate(part.value, seed));
    } else {
      form.append(part.name, JSON.stringify(fillDeep(part.value, seed)));
    }
  }
  return form;
}

function accepted(action: ActionConfig, status: number): boolean {
  return action.expectStatus === undefined ? status >= 200 && status < 300 : status === action.expectStatus;
}

/**
 * Every request is sent on a connection of its own. Each stage starts a version on the same port as
 * the stage before, and a pooled connection to the stopped server would fail the first request of the
 * new stage: a false break. A header from the config cannot turn this off.
 */
export function withConnectionClose(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'connection') out[name] = value;
  }
  out.connection = 'close';
  return out;
}

/** Sends one configured request. A network failure is a result (status 0), not an exception. */
export async function sendAction(
  baseUrl: string,
  action: ActionConfig,
  seedValues: SeedValues,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<SentRequest> {
  // One {{unique}} per request: new each time, and the same everywhere inside this request.
  const seed: SeedValues = { ...seedValues, [UNIQUE_KEY]: newUniqueValue() };
  const path = fillTemplate(action.path, seed);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(action.headers)) {
    headers[name] = fillTemplate(value, seed);
  }
  let body: string | FormData | undefined;
  if (action.form !== undefined) {
    // fetch sets the multipart content-type with its boundary.
    body = await buildForm(action.form, seed);
  } else if (action.body !== undefined) {
    body = JSON.stringify(fillDeep(action.body, seed));
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
      headers['content-type'] = 'application/json';
    }
  }
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: action.method,
      headers: withConnectionClose(headers),
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (accepted(action, response.status)) {
      return { method: action.method, path, status: response.status, ok: true };
    }
    return {
      method: action.method,
      path,
      status: response.status,
      ok: false,
      error: shortText(text) || `unexpected status ${response.status}`,
    };
  } catch (error) {
    return { method: action.method, path, status: 0, ok: false, error: describeError(error) };
  }
}
