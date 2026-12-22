import axios from 'axios';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Agent } from 'node:https';
import { performance } from 'node:perf_hooks';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_TIMEOUT_MS = 2147483647;

// Keep Node's usual trust store (including NODE_EXTRA_CA_CERTS).
const httpsAgent = new Agent({ rejectUnauthorized: true });
const transportCodes = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'ENODATA',
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT',
  'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN',
  'ENETRESET', 'EPIPE', 'ERR_SOCKET_CLOSED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_CRL',
  'INVALID_CA', 'CERT_SIGNATURE_FAILURE', 'CERT_NOT_YET_VALID',
  'CERT_HAS_EXPIRED', 'CERT_REVOKED', 'CERT_UNTRUSTED'
]);

function validateInput(config, signal) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Request configuration must be an object');
  }

  const { url, method, headers, body, timeoutMs } = config;
  let parsed;
  try {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error();
    parsed = new URL(url);
  } catch {
    throw new TypeError('Request URL must be a valid HTTP or HTTPS URL');
  }

  if (!parsed.hostname || !['http:', 'https:'].includes(parsed.protocol)) {
    throw new TypeError('Request URL must be a valid HTTP or HTTPS URL');
  }
  if (typeof method !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) {
    throw new TypeError('Invalid HTTP method');
  }
  if (!headers || typeof headers !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(headers))) {
    throw new TypeError('Request headers must be a plain object');
  }
  for (const [name, value] of Object.entries(headers)) {
    try {
      validateHeaderName(name);
      const values = Array.isArray(value) ? value : [value];
      if (!values.length || values.some((item) => typeof item !== 'string')) {
        throw new Error();
      }
      for (const item of values) validateHeaderValue(name, item);
    } catch {
      throw new TypeError('Invalid request header name or value');
    }
  }
  if (body !== null && typeof body !== 'string') {
    throw new TypeError('Request body must be a string or null');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError('Request timeout must be a positive integer within the timer range');
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError('Cancellation signal must be an AbortSignal');
  }
}

// Only recognized network/protocol errors are endpoint observations.
// Prefer the underlying Node error when Axios wraps it.
function transportError(error) {
  const queue = [error];
  const seen = new Set();
  let result;
  while (queue.length) {
    const current = queue.shift();
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const code = current.code;
    if (typeof code === 'string' &&
        (transportCodes.has(code) || /^(ERR_(TLS|SSL|OSSL)_|HPE_|Z_)/.test(code))) {
      result = current;
    }
    if (current.cause) queue.push(current.cause);
    if (Array.isArray(current.errors)) queue.push(...current.errors);
  }

  if (result) {
    return { errorCode: result.code, errorMessage: result.message || result.code };
  }
  if (error.code === 'ERR_BAD_RESPONSE' && error.message === 'stream has been aborted') {
    return { errorCode: 'ECONNRESET', errorMessage: 'Response stream ended prematurely' };
  }
  return null;
}

function safeDiagnostic(message, config) {
  // Native network errors normally carry only addresses and error descriptions.
  // Still remove URL credentials, query data and configured header values.
  let safe = String(message).replace(/https?:\/\/[^\s]+/gi, '[URL]');
  const url = new URL(config.url);
  const secrets = [url.username, url.password, url.search.slice(1), config.body];
  for (const value of url.searchParams.values()) secrets.push(value);
  for (const value of Object.values(config.headers)) {
    secrets.push(...(Array.isArray(value) ? value : [value]));
  }
  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join('[REDACTED]');
  }
  return safe;
}

export async function executeRequest(config, signal) {
  validateInput(config, signal);

  const startedAt = performance.now();
  const duration = () => performance.now() - startedAt;
  const controller = new AbortController();
  let termination;
  let timer;

  function terminate(outcome) {
    if (termination !== undefined) return;
    termination = { outcome, durationMs: duration() };
    controller.abort();
  }

  const deadlineExpired = () => duration() >= config.timeoutMs;
  const cancel = () => terminate(deadlineExpired() ? 'TIMEOUT' : 'CANCELLED');

  try {
    if (signal?.aborted) terminate('CANCELLED');
    else signal?.addEventListener('abort', cancel, { once: true });
    if (termination) return termination;

    timer = setTimeout(() => terminate('TIMEOUT'), config.timeoutMs);

    const response = await axios.request({
      adapter: 'http',
      url: config.url,
      method: config.method,
      headers: config.headers,
      data: config.body,
      transformRequest: [(data) => data],
      // Decode ourselves, so Axios cannot parse JSON or strip a UTF-8 BOM.
      responseType: 'arraybuffer',
      transformResponse: [(data) => data],
      validateStatus: () => true,
      maxRedirects: 0,
      maxContentLength: MAX_RESPONSE_BYTES,
      timeout: 0,
      signal: controller.signal,
      httpsAgent,
      proxy: false
    });

    if (!termination && deadlineExpired()) terminate('TIMEOUT');
    if (termination) return termination;
    return {
      outcome: 'RESPONSE',
      durationMs: duration(),
      statusCode: response.status,
      headers: { ...response.headers.toJSON() },
      body: response.data.toString('utf8')
    };
  } catch (error) {
    if (!termination && deadlineExpired()) terminate('TIMEOUT');
    if (termination) return termination;

    if (error.code === 'ERR_BAD_RESPONSE' &&
        error.message.startsWith('maxContentLength size of ')) {
      throw new RangeError('Response exceeds the executor size limit (1 MiB)');
    }
    const observation = transportError(error);
    if (observation) {
      return {
        outcome: 'TRANSPORT_ERROR',
        durationMs: duration(),
        errorCode: observation.errorCode,
        errorMessage: safeDiagnostic(observation.errorMessage, config)
      };
    }

    // Axios errors can carry the entire request configuration, including secrets.
    // Never propagate them outside this component.
    throw new Error('Unexpected request execution error');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}
