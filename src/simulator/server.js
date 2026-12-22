import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { constants } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const host = '127.0.0.1';
const defaultCertificateDirectory = fileURLToPath(new URL('../../certs/simulator/', import.meta.url));
const healthyBody = { status: 'ok' };

const behaviors = {
  healthy: { statusCode: 200, body: healthyBody },
  connection_failure: {},
  tls_failure: { statusCode: 200, body: healthyBody },
  timeout: { delayMs: 5000, statusCode: 200, body: healthyBody },
  http_failure: { statusCode: 503, body: { status: 'error' } },
  slow_response: { delayMs: 500, statusCode: 200, body: healthyBody },
  invalid_format: { statusCode: 200, body: 'This is not JSON' }
};

function validateChange(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) {
    throw new TypeError('Provide a nonempty configuration object');
  }

  const behavior = Object.hasOwn(patch, 'behavior') ? patch.behavior : current.behavior;
  if (typeof behavior !== 'string' || !Object.hasOwn(behaviors, behavior)) {
    throw new TypeError('Unsupported behavior');
  }

  const configurable = ['behavior'];
  if (behavior === 'timeout' || behavior === 'slow_response') configurable.push('delayMs', 'body');
  if (behavior === 'http_failure') configurable.push('statusCode', 'body');
  if (behavior === 'healthy' || behavior === 'invalid_format') configurable.push('body');
  for (const key of Object.keys(patch)) {
    if (!configurable.includes(key)) throw new TypeError(`Unsupported configuration field for ${behavior}: ${key}`);
  }

  const config = {
    ...(behavior === current.behavior ? current : { behavior, ...behaviors[behavior] }),
    ...patch
  };
  if (Object.hasOwn(config, 'delayMs') &&
      (!Number.isInteger(config.delayMs) || config.delayMs < 1 || config.delayMs > 2147483647)) {
    throw new TypeError('delayMs must be an integer between 1 and 2147483647');
  }
  if (behavior === 'http_failure' &&
      (!Number.isInteger(config.statusCode) || config.statusCode < 201 || config.statusCode > 599)) {
    throw new TypeError('statusCode must be an integer between 201 and 599');
  }
  if (behavior === 'invalid_format') {
    if (typeof config.body !== 'string') throw new TypeError('Invalid-format body must be a string');
    try {
      JSON.parse(config.body);
    } catch {
      return config;
    }
    throw new TypeError('Invalid-format body must be invalid JSON');
  }

  return config;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function trackConnections(server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return { server, sockets };
}

function closeListener(listener) {
  if (!listener) return Promise.resolve();
  return new Promise((resolve, reject) => {
    listener.server.close((error) => error ? reject(error) : resolve());
    for (const socket of listener.sockets) socket.destroy();
  });
}

function respond(config, response) {
  const invalidFormat = config.behavior === 'invalid_format';
  const send = () => {
    if (response.destroyed) return;
    response.writeHead(config.statusCode, {
      'Content-Type': 'application/json; charset=utf-8'
    });
    response.end(invalidFormat ? config.body : JSON.stringify(config.body));
  };

  if (config.delayMs) {
    const timer = setTimeout(send, config.delayMs);
    response.once('close', () => clearTimeout(timer));
  } else {
    send();
  }
}

async function startEndpoint(endpoint, config, certificates) {
  if (config.behavior === 'connection_failure') return;
  const material = config.behavior === 'tls_failure' ? certificates.untrusted : certificates.trusted;
  const server = createHttpsServer({ ...material, secureOptions: constants.SSL_OP_NO_TICKET },
    (_request, response) => respond(endpoint.config, response));
  const listener = trackConnections(server);
  endpoint.port = await listen(server, endpoint.port);
  endpoint.listener = listener;
}

async function stopEndpoint(endpoint) {
  await closeListener(endpoint.listener);
  endpoint.listener = null;
}

function snapshot(endpoint) {
  return { id: endpoint.id, url: `https://${host}:${endpoint.port}/`, ...endpoint.config };
}

function applyChange(endpoint, patch, certificates) {
  const operation = endpoint.pending.then(async () => {
    const previous = endpoint.config;
    const config = validateChange(previous, patch);
    const listenerChanged = previous.behavior !== config.behavior &&
      [previous.behavior, config.behavior].some((behavior) =>
        behavior === 'connection_failure' || behavior === 'tls_failure');

    if (listenerChanged) {
      await stopEndpoint(endpoint);
      try {
        await startEndpoint(endpoint, config, certificates);
      } catch (error) {
        try {
          await startEndpoint(endpoint, previous, certificates);
        } catch (restoreError) {
          endpoint.config = { behavior: 'connection_failure' };
          throw new AggregateError([error, restoreError], 'Could not start or restore endpoint listener');
        }
        throw error;
      }
    }
    endpoint.config = config;
    return snapshot(endpoint);
  });
  endpoint.pending = operation.catch(() => {});
  return operation;
}

export async function startSimulator({
  endpointCount = 3,
  basePort = 8443,
  controlPort = 8080,
  certificateDirectory = defaultCertificateDirectory
} = {}) {
  if (!Number.isInteger(endpointCount) || endpointCount < 1 || endpointCount > 65535 ||
      !Number.isInteger(basePort) || basePort < 0 || basePort > 65535 ||
      (basePort !== 0 && basePort + endpointCount - 1 > 65535) ||
      !Number.isInteger(controlPort) || controlPort < 0 || controlPort > 65535 ||
      (basePort !== 0 && controlPort >= basePort && controlPort < basePort + endpointCount)) {
    throw new RangeError('Invalid simulator endpoint count or port configuration');
  }

  const certificates = {
    trusted: {
      key: await readFile(join(certificateDirectory, 'trusted.key.pem')),
      cert: await readFile(join(certificateDirectory, 'trusted.cert.pem'))
    },
    untrusted: {
      key: await readFile(join(certificateDirectory, 'untrusted.key.pem')),
      cert: await readFile(join(certificateDirectory, 'untrusted.cert.pem'))
    }
  };
  const endpoints = Array.from({ length: endpointCount }, (_, index) => ({
    id: String(index + 1),
    port: basePort === 0 ? 0 : basePort + index,
    config: { behavior: 'healthy', ...behaviors.healthy },
    listener: null,
    pending: Promise.resolve()
  }));

  const app = express();
  app.use(express.json());
  app.get('/control/endpoints', (_request, response) => response.json(endpoints.map(snapshot)));
  app.get('/control/endpoints/:id', (request, response) => {
    const endpoint = endpoints.find(({ id }) => id === request.params.id);
    if (!endpoint) return response.status(404).json({ error: 'Endpoint not found' });
    response.json(snapshot(endpoint));
  });
  app.patch('/control/endpoints/:id', async (request, response) => {
    const endpoint = endpoints.find(({ id }) => id === request.params.id);
    if (!endpoint) return response.status(404).json({ error: 'Endpoint not found' });
    response.json(await applyChange(endpoint, request.body, certificates));
  });
  app.use((error, _request, response, next) => {
    if (response.headersSent) return next(error);
    const status = error instanceof TypeError ? 400 : error.status ?? 500;
    if (status >= 500) console.error(error);
    response.status(status).json({ error: status >= 500 ? 'Simulator configuration failed' : error.message });
  });

  let control;
  let closePromise;
  const close = () => {
    closePromise ??= (async () => {
      await closeListener(control);
      await Promise.all(endpoints.map(async (endpoint) => {
        await endpoint.pending;
        await stopEndpoint(endpoint);
      }));
    })();
    return closePromise;
  };

  try {
    for (const endpoint of endpoints) await startEndpoint(endpoint, endpoint.config, certificates);
    const controlServer = createHttpServer(app);
    const controlListener = trackConnections(controlServer);
    const actualControlPort = await listen(controlServer, controlPort);
    control = controlListener;
    return {
      controlUrl: `http://${host}:${actualControlPort}/control/endpoints`,
      endpoints: endpoints.map(snapshot),
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}
