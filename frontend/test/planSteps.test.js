import assert from 'node:assert/strict';
import { test } from 'node:test';
import { STATE_LABELS, plannedSteps, stepsAfter } from '../src/planSteps.js';

const plan = { steps: [
  { step_id: 'a', action_type: 'gmail_draft', description: 'Draft email', tier: 'reversible' },
  { step_id: 'b', action_type: 'gmail_send', description: 'Send email', tier: 'irreversible' },
] };
const states = steps => steps.map(step => step.status);

test('every step is visible before anything runs', () => {
  assert.deepEqual(plannedSteps(plan).map(step => [step.description, step.tier, step.status]),
    [['Draft email', 'reversible', 'planned'], ['Send email', 'irreversible', 'planned']]);
  assert.deepEqual(plannedSteps(undefined), []);
});

test('each event changes only its own step', () => {
  let steps = stepsAfter(plannedSteps(plan), 'step_completed', { step_id: 'a', output: {} });
  assert.deepEqual(states(steps), ['completed', 'planned']);
  steps = stepsAfter(steps, 'pending_approval', { step_id: 'b', summary: 'Send the email "Late" to sam@example.com' });
  assert.deepEqual(states(steps), ['completed', 'waiting']);
  assert.equal(steps[1].summary, 'Send the email "Late" to sam@example.com');
  assert.deepEqual(states(stepsAfter(steps, 'step_approved', { step_id: 'b' })), ['completed', 'running']);
  assert.deepEqual(states(stepsAfter(steps, 'step_rejected', { step_id: 'b' })), ['completed', 'rejected']);
});

test('a dashboard opened in the middle of a plan shows the steps it hears about', () => {
  assert.deepEqual(states(stepsAfter([], 'step_completed', { step_id: 'c', action_type: 'app_open' })), ['completed']);
  assert.deepEqual(stepsAfter([], 'step_approved', { step_id: 'c' }), []);
});

test('every state has a label', () => {
  for (const event of ['pending_approval', 'step_approved', 'step_completed', 'step_error', 'step_rejected', 'step_skipped']) {
    assert.ok(STATE_LABELS[stepsAfter(plannedSteps(plan), event, { step_id: 'a' })[0].status], event);
  }
});
