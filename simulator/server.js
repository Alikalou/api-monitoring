import express from 'express';
import https from 'node:https';
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const HOST = '127.0.0.1';
const healthyBody = '{"status":"ok"}';
const defaults = {
  healthy: { body: healthyBody },
  connection_failure: {},
  tls_failure: {},
  timeout: { delayMs: 5000, body: healthyBody },
  http_failure: { statusCode: 500, body: '{"error":"simulated failure"}' },
  slow: { delayMs: 800, body: healthyBody },
  invalid_format: { body: 'not valid JSON' }
};

class InvalidConfig extends Error {}

function configFor(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    throw new InvalidConfig('Expected a non-empty JSON object');
  }
  const behavior = Object.hasOwn(patch, 'behavior') ? patch.behavior : current.behavior;
  if (typeof behavior !== 'string' || !Object.hasOwn(defaults, behavior)) {
    throw new InvalidConfig('Unsupported behavior');
  }
  const base = behavior === current.behavior ? current : { behavior, ...defaults[behavior] };
  for (const key of Object.keys(patch)) {
    if (key !== 'behavior' && !Object.hasOwn(defaults[behavior], key)) {
      throw new InvalidConfig('Unsupported field for this behavior: ' + key);
    }
  }
  const next = { ...base, ...patch };
  if (Object.hasOwn(next, 'delayMs') &&
      (!Number.isInteger(next.delayMs) || next.delayMs < 1 || next.delayMs > 60000)) {
    throw new InvalidConfig('delayMs must be an integer between 1 and 60000');
  }
  if (Object.hasOwn(next, 'statusCode') &&
      (!Number.isInteger(next.statusCode) || next.statusCode < 400 || next.statusCode > 599)) {
    throw new InvalidConfig('statusCode must be an integer between 400 and 599');
  }
  if (Object.hasOwn(next, 'body')) {
    if (typeof next.body !== 'string') throw new InvalidConfig('body must be a string');
    let validJson = true;
    try { JSON.parse(next.body); } catch { validJson = false; }
    if (behavior === 'invalid_format' ? validJson : !validJson) {
      throw new InvalidConfig(behavior === 'invalid_format' ? 'body must be malformed JSON' : 'body must be valid JSON');
    }
  }
  return next;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function close(server, sockets) {
  if (!server) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    for (const socket of sockets) socket.destroy();
  });
}

function trackSockets(server) {
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  return sockets;
}

function createEndpoint(id, port, certificates) {
  let config = { behavior: 'healthy', ...defaults.healthy };
  let server;
  let sockets;
  let queue = Promise.resolve();
  let closing = false;
  const app = express();
  app.disable('x-powered-by');
  app.get('/api/' + id, (req, res) => {
    const snapshot = config;
    const send = () => res.status(snapshot.statusCode ?? 200)
      .type('application/json').send(snapshot.body ?? healthyBody);
    if (snapshot.delayMs) {
      const timer = setTimeout(send, snapshot.delayMs);
      res.once('close', () => clearTimeout(timer));
    } else send();
  });

  async function start(behavior) {
    // Restarting the server for TLS transitions invalidates old connections
    // and session tickets; a new context alone would not guarantee a handshake.
    const credentials = behavior === 'tls_failure' ? certificates.invalid : certificates.valid;
    const candidate = https.createServer({
      ...credentials, sessionIdContext: randomBytes(16).toString('hex')
    }, app);
    const candidateSockets = trackSockets(candidate);
    port = await listen(candidate, port);
    server = candidate;
    sockets = candidateSockets;
  }

  async function stop() {
    if (!server) return;
    await close(server, sockets);
    server = undefined;
  }

  const view = () => ({ id, url: 'https://' + HOST + ':' + port + '/api/' + id, ...config });

  function update(patch) {
    if (closing) return Promise.reject(new Error('Simulator is closing'));
    const operation = queue.then(async () => {
      const next = configFor(config, patch);
      const previous = config.behavior;
      const target = next.behavior;
      if (previous !== target) {
        if (target === 'connection_failure') await stop();
        else if (previous === 'connection_failure') await start(target);
        else if (previous === 'tls_failure' || target === 'tls_failure') {
          await stop();
          try {
            await start(target);
          } catch (error) {
            // Keep the previous behavior if possible; otherwise accurately
            // report the stopped listener instead of claiming it recovered.
            try { await start(previous); }
            catch { config = { behavior: 'connection_failure' }; }
            throw error;
          }
        }
      }
      config = next;
      return view();
    });
    queue = operation.catch(() => {});
    return operation;
  }

  return {
    start: () => start(config.behavior),
    view,
    update,
    async close() {
      closing = true;
      await queue;
      await stop();
    }
  };
}

export async function startSimulator({ certificates, count = 3, basePort = 3101, controlPort = 3100 } = {}) {
  if (!certificates?.valid || !certificates?.invalid) throw new Error('Certificates required');
  if (!Number.isInteger(count) || count < 1) throw new Error('count must be a positive integer');
  for (const port of [basePort, controlPort]) {
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  }
  if (basePort && basePort + count - 1 > 65535) throw new Error('Endpoint port range exceeds 65535');
  if (basePort && controlPort >= basePort && controlPort < basePort + count) {
    throw new Error('Control port conflicts with endpoint port range');
  }

  const endpoints = new Map();
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json());
  app.get('/control/endpoints', (req, res) => res.json([...endpoints.values()].map(e => e.view())));
  app.get('/control/endpoints/:id', (req, res) => {
    const endpoint = endpoints.get(req.params.id);
    if (!endpoint) return res.status(404).json({ error: 'Unknown endpoint' });
    res.json(endpoint.view());
  });
  app.patch('/control/endpoints/:id', async (req, res) => {
    const endpoint = endpoints.get(req.params.id);
    if (!endpoint) return res.status(404).json({ error: 'Unknown endpoint' });
    res.json(await endpoint.update(req.body));
  });
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err instanceof InvalidConfig ? 400 : err.status === 400 ? 400 : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: status === 500 ? 'Could not apply configuration' : err.message });
  });

  const controller = http.createServer(app);
  const controllerSockets = trackSockets(controller);
  let controllerStarted = false;
  try {
    for (let i = 1; i <= count; i++) {
      const endpoint = createEndpoint(String(i), basePort ? basePort + i - 1 : 0, certificates);
      endpoints.set(String(i), endpoint);
      await endpoint.start();
    }
    controlPort = await listen(controller, controlPort);
    controllerStarted = true;
  } catch (error) {
    await Promise.allSettled([...endpoints.values()].map(e => e.close()));
    throw error;
  }

  let shutdown;
  return {
    controlUrl: 'http://' + HOST + ':' + controlPort,
    endpoints: () => [...endpoints.values()].map(e => e.view()),
    close() {
      return shutdown ??= (async () => {
        if (controllerStarted) await close(controller, controllerSockets);
        await Promise.all([...endpoints.values()].map(e => e.close()));
      })();
    }
  };
}
