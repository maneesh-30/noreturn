import { VersionStartError } from '../errors.ts';
import type { Lab } from '../lab/lab.ts';
import type { ActionConfig, Config, RequestRecord, RunData, SeedValues, StageInfo, VersionName } from '../types.ts';
import { describeError } from '../util/text.ts';
import { sendAction, type SentRequest } from './http.ts';

/** Everything one stage needs while it runs. */
export interface StageContext {
  lab: Lab;
  config: Config;
  data: RunData;
  seed: SeedValues;
  stage: StageInfo;
}

function base(ctx: StageContext, version: VersionName, action: string, kind: ActionConfig['kind']): RequestRecord {
  const record: RequestRecord = {
    stage: ctx.stage.id,
    stageKind: ctx.stage.kind,
    version,
    action,
    actionKind: kind,
    role: 'probe',
    method: '',
    path: '',
    status: 0,
    ok: false,
  };
  if (ctx.stage.write !== undefined) record.write = ctx.stage.write;
  return record;
}

export async function send(
  ctx: StageContext,
  version: VersionName,
  action: ActionConfig,
  role: 'probe' | 'step',
): Promise<void> {
  const sent: SentRequest = await sendAction(ctx.lab.baseUrl(version), action, ctx.seed);
  const record = { ...base(ctx, version, action.name, action.kind), role, method: sent.method, path: sent.path };
  record.status = sent.status;
  record.ok = sent.ok;
  if (sent.error !== undefined) record.error = sent.error;
  ctx.data.requests.push(record);
}

/**
 * Sends the configured actions that apply to this version, reads before writes.
 * In a mixed stage the new version only reads: the one write it was meant to run has
 * already been sent as a step, and any other write would change the database and
 * blame the wrong write later.
 */
export async function probe(ctx: StageContext, version: VersionName): Promise<void> {
  const readsOnly = ctx.stage.kind === 'mixed' && version === 'new';
  const applicable = ctx.config.actions.filter(
    (action) => action.versions.includes(version) && (!readsOnly || action.kind === 'read'),
  );
  const ordered = [
    ...applicable.filter((action) => action.kind === 'read'),
    ...applicable.filter((action) => action.kind === 'write'),
  ];
  for (const action of ordered) await send(ctx, version, action, 'probe');
}

/**
 * Starts a version. When `mayFail` is set, a version that does not come up is recorded as a
 * failure of this stage instead of stopping the whole run.
 */
export async function startVersion(ctx: StageContext, version: VersionName, mayFail: boolean): Promise<boolean> {
  try {
    await ctx.lab.start(version);
    return true;
  } catch (error) {
    if (!mayFail || !(error instanceof VersionStartError)) throw error;
    const record = base(ctx, version, 'start', 'read');
    record.role = 'start';
    record.method = 'START';
    record.path = ctx.config[version].healthPath;
    record.error = describeError(error);
    ctx.data.requests.push(record);
    return false;
  }
}

export async function runChecks(ctx: StageContext, fill: (sql: string, seed: SeedValues) => string): Promise<void> {
  for (const check of ctx.config.mustHold) {
    const outcome = await ctx.lab.check(fill(check.sql, ctx.seed));
    ctx.data.checks.push({
      stage: ctx.stage.id,
      stageKind: ctx.stage.kind,
      ...(ctx.stage.write === undefined ? {} : { write: ctx.stage.write }),
      name: check.name,
      ok: outcome.ok,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    });
  }
}
