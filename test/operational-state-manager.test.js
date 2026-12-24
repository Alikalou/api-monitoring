import { test } from 'node:test';
import assert from 'node:assert/strict';
import { determineNextState } from '../src/monitoring/operational-state-manager.js';

test('determines operational state for all health transitions', () => {
  const cases = [
    ['UNKNOWN', [], 'HEALTHY', true],
    ['UNKNOWN', ['AF-01'], 'UNHEALTHY', true],
    ['HEALTHY', [], 'HEALTHY', false],
    ['HEALTHY', ['AF-05', 'AF-06'], 'UNHEALTHY', true],
    ['UNHEALTHY', ['AF-08'], 'UNHEALTHY', false],
    ['UNHEALTHY', [], 'HEALTHY', true]
  ];

  for (const [previousHealthStatus, failureCodes, healthStatus, changed] of cases) {
    const before = Date.now();
    const state = determineNextState(previousHealthStatus, failureCodes);
    const after = Date.now();

    assert.ok(state.last_completed_at instanceof Date);
    assert.ok(state.last_completed_at.getTime() >= before);
    assert.ok(state.last_completed_at.getTime() <= after);

    const expected = {
      health_status: healthStatus,
      active_failure_codes: failureCodes,
      last_completed_at: state.last_completed_at
    };

    if (changed) {
      expected.last_transition_at = state.last_completed_at;
    }

    assert.deepEqual(state, expected, `${previousHealthStatus} -> ${healthStatus}`);
  }
});

test('does not modify or retain a mutable reference to the classifier failure array', () => {
  const failureCodes = ['AF-05', 'AF-07'];
  const state = determineNextState('HEALTHY', failureCodes);

  assert.deepEqual(failureCodes, ['AF-05', 'AF-07']);
  assert.notEqual(state.active_failure_codes, failureCodes);
  failureCodes.push('AF-06');
  assert.deepEqual(state.active_failure_codes, ['AF-05', 'AF-07']);
});

test('rejects invalid previous health statuses and non-array failure inputs', () => {
  for (const status of [undefined, null, 'INVALID']) {
    assert.throws(() => determineNextState(status, []), TypeError);
  }

  for (const failureCodes of [undefined, null, 'AF-01', { failureCodes: [] }]) {
    assert.throws(() => determineNextState('HEALTHY', failureCodes), TypeError);
  }
});
