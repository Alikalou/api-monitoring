export function buildOperationalStateUpdate(previousHealthStatus, failureCodes) {
  if (!['UNKNOWN', 'HEALTHY', 'UNHEALTHY'].includes(previousHealthStatus)) {
    throw new TypeError('Invalid previous health status');
  }

  if (!Array.isArray(failureCodes)) {
    throw new TypeError('failureCodes must be an array');
  }

  const healthStatus = failureCodes.length === 0 ? 'HEALTHY' : 'UNHEALTHY';
  const completedAt = new Date();
  const update = {
    health_status: healthStatus,
    active_failure_codes: [...failureCodes],
    last_completed_at: completedAt
  };

  if (previousHealthStatus !== healthStatus) {
    update.last_transition_at = completedAt;
  }

  return update;
}
