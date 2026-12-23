/** The steps of a plan as the chat shows them: all of them as soon as the plan exists, each with its current state. */

const STATE_AFTER = {
  pending_approval: 'waiting',
  step_approved: 'running',
  step_completed: 'completed',
  step_error: 'error',
  step_rejected: 'rejected',
  step_skipped: 'skipped',
};

export const STATE_LABELS = {
  planned: 'planned',
  waiting: 'needs your yes',
  running: 'running',
  completed: 'done',
  error: 'failed',
  rejected: 'you said no',
  skipped: 'skipped',
};

export const plannedSteps = plan => (plan?.steps || []).map(step => ({ ...step, status: 'planned' }));

/** The steps after an event about one of them */
export function stepsAfter(steps, event, data) {
  const status = STATE_AFTER[event];
  if (steps.some(step => step.step_id === data.step_id)) {
    return steps.map(step => (step.step_id === data.step_id ? { ...step, ...data, status } : step));
  }
  // The dashboard was opened in the middle of a plan
  return data.action_type ? [...steps, { ...data, status }] : steps;
}
