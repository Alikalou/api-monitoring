import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOperationalStateUpdate } from '../src/monitoring/operational-state-manager.js';

for (const [previous, expected, failureCodes] of [
  ['UNKNOWN', 'HEALTHY', []],
  ['UNKNOWN', 'UNHEALTHY', ['AF-01']],
  ['HEALTHY', 'HEALTHY', []],
  ['HEALTHY', 'UNHEALTHY', ['AF-05', 'AF-06']],
  ['UNHEALTHY', 'UNHEALTHY', ['AF-07']],
  ['UNHEALTHY', 'HEALTHY', []]
]) {
  test(`builds the operational state update for ${previous} → ${expected}`, (t) => {
    const now = new Date('2026-01-01T12:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });

    const update = buildOperationalStateUpdate(previous, failureCodes);
    assert.equal(update.health_status, expected);
    assert.deepEqual(update.active_failure_codes, failureCodes);
    assert.deepEqual(update.last_completed_at, now);

    if (previous !== expected) {
      assert.equal(update.last_transition_at, update.last_completed_at);
    } else {
      assert.equal(Object.hasOwn(update, 'last_transition_at'), false);
    }
  });
}

test('rejects invalid previous statuses and non-array failure codes', () => {
  assert.throws(() => buildOperationalStateUpdate('INVALID', []), TypeError);
  assert.throws(() => buildOperationalStateUpdate('UNKNOWN', null), TypeError);
});
