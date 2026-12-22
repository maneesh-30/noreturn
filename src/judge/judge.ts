import type { CheckRecord, RequestRecord, RunData, StageKind } from '../types.ts';
import { describeNotTested, describeTested } from './coverage.ts';
import type { Finding, OrdinaryBug, Phase, PointOfNoReturn, Verdict } from './verdict.ts';

const ALONE: readonly StageKind[] = ['old-alone', 'new-alone'];
const PHASES: Record<Exclude<StageKind, 'old-alone' | 'new-alone'>, Phase> = {
  'old-on-updated-db': 'after-database-update',
  mixed: 'while-both-run',
  back: 'going-back',
};

const isAlone = (kind: StageKind): boolean => ALONE.includes(kind);
const requestKey = (request: RequestRecord): string => `${request.version}\u0000${request.action}`;

function requestFinding(request: RequestRecord): Finding {
  const phase = PHASES[request.stageKind as keyof typeof PHASES];
  const finding: Finding = {
    type: request.role === 'start' ? 'start' : 'action',
    name: request.action,
    version: request.version,
    phase,
    stage: request.stage,
    status: request.status,
  };
  if (request.write !== undefined) finding.write = request.write;
  if (request.role !== 'start') {
    finding.method = request.method;
    finding.path = request.path;
  }
  if (request.error !== undefined) finding.error = request.error;
  return finding;
}

function checkFinding(check: CheckRecord): Finding {
  const finding: Finding = {
    type: 'check',
    name: check.name,
    phase: PHASES[check.stageKind as keyof typeof PHASES],
    stage: check.stage,
  };
  if (check.write !== undefined) finding.write = check.write;
  if (check.error !== undefined) finding.error = check.error;
  return finding;
}

function collectOrdinaryBugs(data: RunData, baseline: Map<string, RequestRecord>): OrdinaryBug[] {
  const bugs: OrdinaryBug[] = [];
  for (const request of baseline.values()) {
    if (request.ok) continue;
    const bug: OrdinaryBug = {
      type: 'action',
      name: request.action,
      version: request.version,
      stage: request.stage,
      method: request.method,
      path: request.path,
      status: request.status,
    };
    if (request.error !== undefined) bug.error = request.error;
    bugs.push(bug);
  }
  const seen = new Set<string>();
  for (const check of data.checks) {
    if (!isAlone(check.stageKind) || check.ok || seen.has(check.name)) continue;
    seen.add(check.name);
    const bug: OrdinaryBug = { type: 'check', name: check.name, stage: check.stage };
    if (check.error !== undefined) bug.error = check.error;
    bugs.push(bug);
  }
  return bugs;
}

function collectFindings(data: RunData, baseline: Map<string, RequestRecord>): Finding[] {
  const findings: Finding[] = [];
  for (const request of data.requests) {
    if (isAlone(request.stageKind) || request.ok) continue;
    // A version that started alone but not here is a finding itself; an action needs a passing baseline.
    if (request.role !== 'start' && baseline.get(requestKey(request))?.ok !== true) continue;
    findings.push(requestFinding(request));
  }
  const ranAlone = new Set(data.checks.filter((check) => isAlone(check.stageKind)).map((check) => check.name));
  const failsAlone = new Set(data.checks.filter((c) => isAlone(c.stageKind) && !c.ok).map((c) => c.name));
  for (const check of data.checks) {
    if (isAlone(check.stageKind) || check.ok) continue;
    if (!ranAlone.has(check.name) || failsAlone.has(check.name)) continue;
    findings.push(checkFinding(check));
  }
  return findings;
}

/** The first step, in the order the lab took them, after which the old version no longer works. */
function findPointOfNoReturn(data: RunData, findings: Finding[]): PointOfNoReturn | undefined {
  const databaseUpdate = findings.find((finding) => finding.phase === 'after-database-update');
  if (databaseUpdate !== undefined) {
    return {
      step: 'database-update',
      kind: 'database-update',
      description:
        'The database update itself: the old version already fails on the updated database, before anyone writes anything.',
      evidence: databaseUpdate,
    };
  }
  for (const write of data.writes) {
    const evidence = findings.find((finding) => finding.phase === 'going-back' && finding.write === write);
    if (evidence !== undefined) {
      return {
        step: write,
        kind: 'write',
        description: `After the new version ran "${write}", going back to the old version fails.`,
        evidence,
      };
    }
  }
  return undefined;
}

function summarize(answer: Verdict['answer'], findings: Finding[], pnr: PointOfNoReturn | undefined): string {
  if (answer === 'will-break') {
    const count = findings.filter((finding) => finding.phase !== 'going-back').length;
    return `Found ${count} failure(s) that did not happen when each version ran alone, once the old and new versions shared the database.`;
  }
  if (answer === 'works-but-no-going-back') {
    return `The versions worked together, but going back to the old version fails after "${pnr?.step ?? 'a new-version write'}".`;
  }
  return 'No break found by the requests and checks that were run. Nothing was claimed beyond that; see what was not tested.';
}

/** Decides the answer from recorded runs. Plain rules, no AI. */
export function judge(data: RunData): Verdict {
  const baseline = new Map<string, RequestRecord>();
  for (const request of data.requests) {
    if (!isAlone(request.stageKind) || request.role !== 'probe') continue;
    if (!baseline.has(requestKey(request))) baseline.set(requestKey(request), request);
  }
  const findings = collectFindings(data, baseline);
  const ordinaryBugs = collectOrdinaryBugs(data, baseline);
  const pointOfNoReturn = findPointOfNoReturn(data, findings);
  const answer = findings.some((finding) => finding.phase !== 'going-back')
    ? 'will-break'
    : findings.length > 0
      ? 'works-but-no-going-back'
      : 'no-break-found';
  const verdict: Verdict = {
    answer,
    summary: summarize(answer, findings, pointOfNoReturn),
    findings,
    ordinaryBugs,
    tested: describeTested(data),
    notTested: describeNotTested(data),
  };
  if (pointOfNoReturn !== undefined) verdict.pointOfNoReturn = pointOfNoReturn;
  return verdict;
}
