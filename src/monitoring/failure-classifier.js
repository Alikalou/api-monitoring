const dnsCodes = new Set(['ENOTFOUND', 'ENODATA']);
const connectionCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EHOSTDOWN',
  'ENETUNREACH', 'ENETDOWN', 'ENETRESET', 'EPIPE', 'EADDRNOTAVAIL'
]);
const tlsCodes = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_CRL', 'INVALID_CA'
]);

function classifyTransportError(code) {
  if (dnsCodes.has(code) || /^EAI_[A-Z0-9_]+$/.test(code)) return 'AF-01';
  if (connectionCodes.has(code)) return 'AF-02';
  if (tlsCodes.has(code) || /^(ERR_TLS_|ERR_SSL_|CERT_)[A-Z0-9_]+$/.test(code)) {
    return 'AF-03';
  }
  // Generic wrappers, protocol/stream errors and OS-level timeouts do not
  // establish a specific cause or that our configured deadline expired.
  return 'AF-08';
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHttpStatus(value) {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

function validateExpectations(expectations) {
  if (!isObject(expectations)) throw new TypeError('Monitoring expectations must be an object');
  const { expectedStatusCode, latencyThresholdMs, expectedResponseFormat = null } = expectations;
  if (!isHttpStatus(expectedStatusCode)) throw new TypeError('Invalid expectedStatusCode');
  if (!Number.isInteger(latencyThresholdMs) || latencyThresholdMs <= 0) {
    throw new TypeError('latencyThresholdMs must be a positive integer');
  }
  if (expectedResponseFormat !== null &&
      (typeof expectedResponseFormat !== 'string' || expectedResponseFormat.toLowerCase() !== 'json')) {
    throw new TypeError('Unsupported expectedResponseFormat');
  }
  return { expectedStatusCode, latencyThresholdMs, validateJson: expectedResponseFormat !== null };
}

/** Classify a completed request observation using the configuration snapshot.
 * Expectations use camelCase; the caller maps persisted endpoint fields.
 * CANCELLED and internal errors are not endpoint assessments.
 */
export function classifyFailures(observation, expectations) {
  const { expectedStatusCode, latencyThresholdMs, validateJson } = validateExpectations(expectations);
  if (!isObject(observation)) throw new TypeError('Request observation must be an object');
  if (!Number.isFinite(observation.durationMs) || observation.durationMs < 0) {
    throw new TypeError('Invalid observation durationMs');
  }

  switch (observation.outcome) {
    case 'TRANSPORT_ERROR':
      if (typeof observation.errorCode !== 'string' || !observation.errorCode.trim()) {
        throw new TypeError('Transport observation requires an errorCode');
      }
      return { failureCodes: [classifyTransportError(observation.errorCode)] };
    case 'TIMEOUT':
      return { failureCodes: ['AF-04'] };
    case 'RESPONSE': {
      if (!isHttpStatus(observation.statusCode) || typeof observation.body !== 'string') {
        throw new TypeError('Response observation requires a valid statusCode and string body');
      }
      const failureCodes = [];
      if (observation.statusCode !== expectedStatusCode) failureCodes.push('AF-05');
      if (observation.durationMs > latencyThresholdMs) failureCodes.push('AF-06');
      if (validateJson) {
        try {
          JSON.parse(observation.body);
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          failureCodes.push('AF-07');
        }
      }
      return { failureCodes };
    }
    default:
      throw new TypeError('Observation does not represent a completed endpoint assessment');
  }
}
