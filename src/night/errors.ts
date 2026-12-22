import { CouldNotTestError } from '../errors.ts';

/** The SonarQube step cannot run because publishing is off. Nothing is merged. */
export class WaitingForSonarError extends CouldNotTestError {
  override name = 'WaitingForSonarError';
}

/** SonarQube gave no usable answer (NONE, an error or a timeout). That is never a pass. */
export class GateUnavailableError extends CouldNotTestError {
  override name = 'GateUnavailableError';
}

/** The release used all of its attempts. */
export class AttemptsExhaustedError extends CouldNotTestError {
  override name = 'AttemptsExhaustedError';
}

export class PlanError extends CouldNotTestError {
  override name = 'PlanError';
}

/** The model said a usage limit was reached. The loop waits and tries again. */
export class UsageLimitError extends Error {
  override name = 'UsageLimitError';
}
