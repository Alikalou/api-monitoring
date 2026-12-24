import { transportFailureCodes } from './transport-errors.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function isStatusCode(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

function validateExpectations(expectations) {
  if (!isPlainObject(expectations)) {
    throw new TypeError('Monitoring expectations must be a plain object');
  }

  const { expectedStatusCode, latencyThresholdMs, expectedResponseFormat = null } = expectations;

  if (!isStatusCode(expectedStatusCode)) {
    throw new RangeError('expectedStatusCode must be an integer between 100 and 599');
  }

  if (
    !Number.isInteger(latencyThresholdMs) ||
    latencyThresholdMs < 1 ||
    latencyThresholdMs > 2147483647
  ) {
    throw new RangeError('latencyThresholdMs must be a positive integer within the database range');
  }

  if (expectedResponseFormat !== null && expectedResponseFormat !== 'json') {
    throw new TypeError('Unsupported expected response format');
  }
}

export function classifyFailures(observation, expectations) {
  validateExpectations(expectations);

  if (!isPlainObject(observation)) {
    throw new TypeError('Request observation must be a plain object');
  }

  if (!['RESPONSE', 'TRANSPORT_ERROR', 'TIMEOUT'].includes(observation.outcome)) {
    throw new TypeError('Request observation does not represent a completed endpoint assessment');
  }

  if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) {
    throw new RangeError('Observation durationMs must be a finite nonnegative number');
  }

  if (observation.outcome === 'TIMEOUT') {
    return { failureCodes: ['AF-04'] };
  }

  if (observation.outcome === 'TRANSPORT_ERROR') {
    const { errorCode } = observation;

    if (typeof errorCode !== 'string' || errorCode.trim() === '') {
      throw new TypeError('Transport observation must contain an error code');
    }

    return { failureCodes: [transportFailureCodes.get(errorCode) ?? 'AF-08'] };
  }

  const { statusCode, headers, body, durationMs } = observation;
  const { expectedStatusCode, latencyThresholdMs, expectedResponseFormat } = expectations;

  if (!isStatusCode(statusCode)) {
    throw new RangeError('Response statusCode must be an integer between 100 and 599');
  }

  if (!isPlainObject(headers) || typeof body !== 'string') {
    throw new TypeError('Response observation must contain plain headers and a textual body');
  }

  const failureCodes = [];

  if (statusCode !== expectedStatusCode) {
    failureCodes.push('AF-05');
  }

  if (durationMs > latencyThresholdMs) {
    failureCodes.push('AF-06');
  }

  if (expectedResponseFormat === 'json') {
    try {
      JSON.parse(body);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }

      failureCodes.push('AF-07');
    }
  }

  return { failureCodes };
}
