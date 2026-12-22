import { CouldNotTestError } from '../errors.ts';

/** The SonarQube step cannot run because publishing is off. Nothing is merged. */
export class WaitingForSonarError extends CouldNotTestError {
  override name = 'WaitingForSonarError';
}

/** A network or provider problem. The step is tried again later; it is not a final answer. */
export class RetryableError extends CouldNotTestError {
  override name = 'RetryableError';
}

/** SonarQube gave no usable answer (NONE, an error or a timeout). That is never a pass. */
export class GateUnavailableError extends RetryableError {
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
