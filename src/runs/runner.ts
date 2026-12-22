import type { Lab } from '../lab/lab.ts';
import type { ActionConfig, RunData, StageInfo, StageKind } from '../types.ts';
import { probe, runChecks, send, startVersion, type StageContext } from './record.ts';
import { fillSql } from './template.ts';

function newStage(lab: Lab, data: RunData, kind: StageKind, write?: string): StageContext {
  const id = write === undefined ? kind : `${kind}:${write}`;
  const stage: StageInfo = write === undefined ? { id, kind } : { id, kind, write };
  data.stages.push(stage);
  return { lab, config: lab.config, data, seed: {}, stage };
}

/** A clean database with the old schema and the seed. The new update is optional. */
async function prepare(ctx: StageContext, withNewUpdate: boolean): Promise<void> {
  await ctx.lab.freshDatabase();
  await ctx.lab.migrate('old');
  ctx.seed = await ctx.lab.seed();
  ctx.data.seedKeys = Object.keys(ctx.seed);
  if (withNewUpdate) await ctx.lab.migrate('new');
}

function next(ctx: StageContext, kind: StageKind, write?: string): StageContext {
  const stage = newStage(ctx.lab, ctx.data, kind, write);
  return { ...ctx, stage: stage.stage };
}

/** One version, on its own. A version that does not start here means the lab cannot answer. */
async function runAlone(lab: Lab, data: RunData, version: 'old' | 'new'): Promise<void> {
  const ctx = newStage(lab, data, `${version}-alone`);
  await prepare(ctx, version === 'new');
  await startVersion(ctx, version, false);
  await probe(ctx, version);
  await runChecks(ctx, fillSql);
  await lab.stopAll();
}

/**
 * The old version on the updated database, then both versions together, before any write.
 * Each stage has its own fresh database, so an old write that works only once is not sent twice
 * to the same data.
 */
async function runUpdatedDatabase(lab: Lab, data: RunData): Promise<void> {
  const updated = newStage(lab, data, 'old-on-updated-db');
  await prepare(updated, true);
  const oldUp = await startVersion(updated, 'old', true);
  if (oldUp) await probe(updated, 'old');
  await runChecks(updated, fillSql);
  await lab.stopAll();

  const mixed = newStage(lab, data, 'mixed');
  await prepare(mixed, true);
  const oldUpAgain = await startVersion(mixed, 'old', true);
  const newUp = await startVersion(mixed, 'new', true);
  if (oldUpAgain) await probe(mixed, 'old');
  if (newUp) await probe(mixed, 'new');
  await runChecks(mixed, fillSql);
  await lab.stopAll();
}

/** The new version runs one write, both versions are probed, then the old version comes back alone. */
async function runWrite(lab: Lab, data: RunData, write: ActionConfig): Promise<void> {
  const mixed = newStage(lab, data, 'mixed', write.name);
  await prepare(mixed, true);
  const oldUp = await startVersion(mixed, 'old', true);
  const newUp = await startVersion(mixed, 'new', true);
  if (!newUp) {
    data.notes.push(`Write "${write.name}" was not tried: the new version did not start next to the old one.`);
  } else {
    await send(mixed, 'new', write, 'step');
    data.writes.push(write.name);
  }
  if (oldUp) await probe(mixed, 'old');
  if (newUp) await probe(mixed, 'new');
  await runChecks(mixed, fillSql);
  await lab.stopAll();

  const back = next(mixed, 'back', write.name);
  if (await startVersion(back, 'old', true)) await probe(back, 'old');
  await runChecks(back, fillSql);
  await lab.stopAll();
}

/** Runs every stage in order. Results are added to `data` as they happen, so a stop keeps them. */
export async function executeRuns(lab: Lab, data: RunData, options: { aloneOnly?: boolean } = {}): Promise<void> {
  await runAlone(lab, data, 'old');
  await runAlone(lab, data, 'new');
  if (options.aloneOnly === true) {
    data.notes.push('Only the two alone stages were run; nothing about sharing a database was tested.');
    return;
  }
  await runUpdatedDatabase(lab, data);
  const writes = lab.config.actions.filter((action) => action.kind === 'write' && action.versions.includes('new'));
  if (writes.length === 0) {
    data.notes.push('No write action is marked for the new version, so no after-write stage was run.');
  }
  for (const write of writes) await runWrite(lab, data, write);
  const skipped = lab.config.actions.filter((a) => a.kind === 'write' && !a.versions.includes('new'));
  for (const action of skipped) {
    data.notes.push(`Write "${action.name}" is not run by the new version, so it was not used as a new-version write.`);
  }
}
