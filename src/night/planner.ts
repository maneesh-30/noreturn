import { PlanError } from './errors.ts';
import { dataBlock, extractJson, isRecord } from './json.ts';

export interface ReleaseSpec {
  id: string;
  title: string;
  goal: string;
  undo: string;
}

const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Checks the Planner's JSON. Every problem is listed so the Planner can be asked once more. */
export function parsePlan(reply: string, maxReleases: number): ReleaseSpec[] {
  let json: unknown;
  try {
    json = extractJson(reply);
  } catch {
    throw new PlanError('The plan is not valid JSON.');
  }
  const list: unknown = isRecord(json) ? json.releases : undefined;
  if (!Array.isArray(list) || list.length === 0) throw new PlanError('The plan needs a non-empty "releases" list.');
  if (list.length > maxReleases) throw new PlanError(`The plan has ${list.length} releases; the most allowed is ${maxReleases}.`);
  const issues: string[] = [];
  const releases: ReleaseSpec[] = [];
  list.forEach((item: unknown, index) => {
    const where = `releases[${index}]`;
    if (!isRecord(item)) {
      issues.push(`${where} must be an object`);
      return;
    }
    const text = (key: string, max: number): string => {
      const value = item[key];
      if (typeof value === 'string' && value.trim() !== '' && value.length <= max) return value.trim();
      issues.push(`${where}.${key} must be a non-empty string of at most ${max} characters`);
      return '';
    };
    const id = text('id', 40);
    if (id !== '' && !ID.test(id)) issues.push(`${where}.id must use lowercase letters, digits and dashes`);
    if (releases.some((other) => other.id === id)) issues.push(`${where}.id "${id}" is used twice`);
    releases.push({ id, title: text('title', 120), goal: text('goal', 2000), undo: text('undo', 1000) });
  });
  if (issues.length > 0) throw new PlanError(`The plan is not valid:\n${issues.join('\n')}`);
  return releases;
}

export function plannerInput(parts: { baseline: unknown; stat: string; issues?: string }): string {
  return [
    'Turn these findings into an ordered list of small releases, each safe to undo.',
    dataBlock('check findings (JSON)', JSON.stringify(parts.baseline, null, 2)),
    dataBlock('changed files (git diff --stat)', parts.stat),
    ...(parts.issues === undefined ? [] : [`Your last answer was refused for these reasons. Fix them:\n${parts.issues}`]),
  ].join('\n\n');
}
