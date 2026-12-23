import type { Answer, VersionName } from '../types.ts';

/** When the failure showed up. */
export type Phase = 'after-database-update' | 'while-both-run' | 'going-back';

export interface Finding {
  type: 'action' | 'check' | 'start';
  name: string;
  version?: VersionName;
  phase: Phase;
  stage: string;
  /** The new-version write that came before this failure, when there was one. */
  write?: string;
  method?: string;
  path?: string;
  status?: number;
  error?: string;
}

/** Something that already failed when its version ran alone: a normal bug, not a break. */
export interface OrdinaryBug {
  type: 'action' | 'check';
  name: string;
  version?: VersionName;
  stage: string;
  method?: string;
  path?: string;
  status?: number;
  error?: string;
}

export interface PointOfNoReturn {
  /** `database-update` or the name of the write action. */
  step: string;
  kind: 'database-update' | 'write';
  description: string;
  evidence: Finding;
}

export interface Verdict {
  answer: Answer;
  summary: string;
  findings: Finding[];
  ordinaryBugs: OrdinaryBug[];
  pointOfNoReturn?: PointOfNoReturn;
  tested: string[];
  notTested: string[];
  /** Clear lines for the person reading the result. */
  warnings: string[];
  /** Set when the check could not be completed (a required action was only answered with 429). Never a pass. */
  incomplete?: string;
}
