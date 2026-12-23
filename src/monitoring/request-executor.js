import axios from 'axios';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Agent } from 'node:https';
import { performance } from 'node:perf_hooks';

const maxResponseBytes = 1024 * 1024;
const httpsAgent = new Agent({
  rejectUnauthorized: true,
  keepAlive: false
});

const transportErrorCodes = new Set([
  // DNS, TCP and socket errors.
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ENETRESET',
  'EPIPE',
  'EADDRNOTAVAIL',
  'EPROTO',
  'ERR_NETWORK',

  // TLS certificate errors.
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',

  // Interrupted or invalid response streams.
  'ERR_STREAM_PREMATURE_CLOSE',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'Z_NEED_DICT'
]);

const transportErrorPatterns = [
  /^EAI_\w+$/,
  /^ERR_TLS_\w+$/,
  /^ERR_SSL_\w+$/,
  /^CERT_\w+$/,
  /^UNABLE_TO_\w+$/,
  /^HPE_\w+$/
];

class ResponseLimitError extends RangeError {}

function validateConfiguration(config, signal) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Request configuration must be an object');
  }

  const { url, method, headers, body, timeoutMs } = config;

  if (
    typeof url !== 'string' ||
    !/^https?:\/\/[^\s/?#]+[^\s]*$/i.test(url)
  ) {
    throw new TypeError('Request URL must be an absolute HTTP or HTTPS URL');
  }

  let parsed;

  try {
    parsed = new URL(url);
  } catch {
    throw new TypeError('Request URL must be an absolute HTTP or HTTPS URL');
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new TypeError('Request URL must be an absolute HTTP or HTTPS URL');
  }

  if (
    typeof method !== 'string' ||
    !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)
  ) {
    throw new TypeError('Invalid HTTP method');
  }

  if (
    !headers ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(headers))
  ) {
    throw new TypeError('Request headers must be a plain object');
  }

  for (const [name, value] of Object.entries(headers)) {
    try {
      validateHeaderName(name);

      const values = Array.isArray(value) ? value : [value];

      if (values.length === 0) {
        throw new TypeError();
      }

      for (const item of values) {
        if (typeof item !== 'string') {
          throw new TypeError();
        }

        validateHeaderValue(name, item);
      }
    } catch {
      throw new TypeError('Invalid request header name or value');
    }
  }

  if (body !== null && typeof body !== 'string') {
    throw new TypeError('Request body must be a string or null');
  }

  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647
  ) {
    throw new RangeError('timeoutMs must be an integer between 1 and 2147483647');
  }

  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError('signal must be an AbortSignal');
  }

  return parsed;
}

function isTransportError(error) {
  const code = error.code;

  return typeof code === 'string' && (
    transportErrorCodes.has(code) ||
    transportErrorPatterns.some((pattern) => pattern.test(code))
  );
}

function parameterValues(encoded) {
  const values = [...new URLSearchParams(encoded).values()];

  // Preserve the original encoding, including spaces encoded as '+'.
  for (const parameter of encoded.split('&')) {
    const separator = parameter.indexOf('=');

    if (separator !== -1) {
      values.push(parameter.slice(separator + 1));
    }
  }

  return values;
}

function redactDiagnosticMessage(message, config, url) {
  const secrets = [
    url.username,
    url.password,
    ...parameterValues(url.search.slice(1)),
    ...Object.values(config.headers).flat(),
    config.body
  ];

  for (const value of [url.username, url.password]) {
    try {
      secrets.push(decodeURIComponent(value));
    } catch {
      // Invalid escapes are already covered by the original value.
    }
  }

  // Authentication and cookie diagnostics may contain individual credentials.
  for (const [name, value] of Object.entries(config.headers)) {
    const headerName = name.toLowerCase();
    const values = Array.isArray(value) ? value : [value];

    if (['authorization', 'proxy-authorization'].includes(headerName)) {
      for (const header of values) {
        const separator = header.indexOf(' ');

        if (separator !== -1) {
          secrets.push(header.slice(separator + 1).trim());
        }
      }
    }

    if (headerName === 'cookie') {
      for (const header of values) {
        for (const cookie of header.split(';')) {
          const separator = cookie.indexOf('=');

          if (separator !== -1) {
            secrets.push(cookie.slice(separator + 1).trim());
          }
        }
      }
    }

    if (
      headerName === 'content-type' &&
      config.body !== null &&
      values.some((item) => /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(item))
    ) {
      for (const value of parameterValues(config.body)) {
        secrets.push(value);
      }
    }
  }

  // A JSON body can contain sensitive values that appear individually in errors.
  if (config.body !== null) {
    try {
      const pending = [JSON.parse(config.body)];

      while (pending.length > 0) {
        const value = pending.pop();

        if (value !== null && typeof value === 'object') {
          for (const child of Object.values(value)) {
            pending.push(child);
          }
        } else if (typeof value === 'string' || typeof value === 'number') {
          secrets.push(String(value));
        }
      }
    } catch {
      // The complete original body is already included for arbitrary text.
    }
  }

  // Include escaped representations that may occur inside diagnostic strings.
  const representations = new Set();

  for (const secret of secrets.filter(Boolean)) {
    representations.add(secret);
    representations.add(JSON.stringify(secret).slice(1, -1));

    try {
      representations.add(encodeURIComponent(secret));
    } catch {
      // A string with invalid Unicode still has its original representation.
    }
  }

  // Redact longer values first to avoid exposing overlapping credentials.
  const secretsToRedact = [...representations]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  for (const secret of secretsToRedact) {
    message = message.replaceAll(secret, '[redacted]');
  }

  return message;
}

function transportDetails(error, config, url) {
  // Axios may wrap a native error or an aggregate of connection errors.
  const visited = new Set();
  const transportErrors = [];

  function visit(current) {
    if (!current || typeof current !== 'object' || visited.has(current)) {
      return;
    }

    visited.add(current);
    visit(current.cause);

    if (Array.isArray(current.errors)) {
      for (const underlyingError of current.errors) {
        visit(underlyingError);
      }
    }

    if (isTransportError(current)) {
      transportErrors.push(current);
    }
  }

  visit(error);

  // Inspect underlying errors first and prefer specific codes to wrappers.
  const genericCodes = new Set([
    'ERR_NETWORK',
    'ECONNABORTED',
    'ERR_STREAM_PREMATURE_CLOSE'
  ]);
  const nativeError = transportErrors.find((item) => !genericCodes.has(item.code)) ??
    transportErrors[0];

  if (!nativeError) {
    return null;
  }

  const messages = transportErrors
    .map((item) => item.message)
    .filter((message) => typeof message === 'string' && message.length > 0);

  const errorMessage = [...new Set(messages)].join(' | ') || nativeError.code;

  return {
    errorCode: nativeError.code,
    errorMessage: redactDiagnosticMessage(errorMessage, config, url)
  };
}

export async function executeRequest(config, signal) {
  const url = validateConfiguration(config, signal);
  const started = performance.now();
  const duration = () => performance.now() - started;
  const deadline = started + config.timeoutMs;
  const controller = new AbortController();

  let termination;
  let timer;
  let responseStream;
  let responseComplete = false;

  function terminate(outcome, elapsed = duration()) {
    // The first cancellation source determines the returned outcome.
    if (termination) {
      return;
    }

    termination = { outcome, durationMs: elapsed };
    controller.abort();
  }

  function checkDeadline(now = performance.now()) {
    if (!termination && now >= deadline) {
      terminate('TIMEOUT', now - started);
    }
  }

  function cancel() {
    // The deadline may already have passed even if its timer has not run.
    const now = performance.now();
    checkDeadline(now);
    terminate('CANCELLED', now - started);
  }

  function scheduleDeadline() {
    checkDeadline();

    if (!termination) {
      timer = setTimeout(
        scheduleDeadline,
        Math.ceil(deadline - performance.now())
      );
    }
  }

  try {
    if (signal?.aborted) {
      terminate('CANCELLED');
    } else {
      signal?.addEventListener('abort', cancel, { once: true });
    }

    scheduleDeadline();

    if (termination) {
      return termination;
    }

    const response = await axios.request({
      adapter: 'http',
      url: config.url,
      method: config.method,
      headers: config.headers,
      data: config.body,
      transformRequest: [(data) => data],
      responseType: 'stream',
      validateStatus: () => true,
      maxRedirects: 0,
      timeout: 0,
      proxy: false,
      httpsAgent,
      signal: controller.signal
    });

    responseStream = response.data;
    checkDeadline();

    if (termination) {
      return termination;
    }

    // Count response bytes as they arrive, before decoding the full body.
    const chunks = [];
    let size = 0;

    for await (const chunk of responseStream) {
      checkDeadline();

      if (termination) {
        return termination;
      }

      size += chunk.length;

      if (size > maxResponseBytes) {
        throw new ResponseLimitError(`Response body exceeds ${maxResponseBytes} bytes`);
      }

      chunks.push(chunk);
    }

    responseComplete = true;

    const body = Buffer.concat(chunks, size).toString('utf8');
    const headers = { ...response.headers.toJSON() };

    const completed = performance.now();
    checkDeadline(completed);

    if (termination) {
      return termination;
    }

    return {
      outcome: 'RESPONSE',
      durationMs: completed - started,
      statusCode: response.status,
      headers,
      body
    };
  } catch (error) {
    const failed = performance.now();
    checkDeadline(failed);

    if (termination) {
      return termination;
    }

    if (error instanceof ResponseLimitError) {
      throw error;
    }

    const details = transportDetails(error, config, url);

    if (details) {
      return {
        outcome: 'TRANSPORT_ERROR',
        durationMs: failed - started,
        ...details
      };
    }

    // Axios errors can contain the complete request configuration and credentials.
    throw new Error('Request executor failed unexpectedly');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);

    if (responseStream && !responseComplete && !responseStream.destroyed) {
      responseStream.destroy();
    }
  }
}
