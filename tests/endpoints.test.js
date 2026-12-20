import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { pool } from '../src/db.js';
import {
    createEndpoint,
    getEndpoints,
    getEndpointById,
    getEnabledEndpoints,
    updateEndpoint,
    deleteEndpoint
} from '../src/endpoints.js';

afterEach(() => mock.restoreAll());

function stubQuery(rows = []) {
    return mock.method(pool, 'query', async () => ({ rows }));
}

test('createEndpoint binds configuration values and leaves defaults to PostgreSQL', async () => {
    const config = {
        name: "API's health",
        url: 'http://localhost:3000/health',
        http_method: 'GET',
        interval_ms: 30000,
        timeout_ms: 5000,
        expected_status_code: 200,
        latency_threshold_ms: 1000
    };
    const row = { id: '1', ...config, enabled: true, health_status: 'UNKNOWN' };
    const query = stubQuery([row]);

    assert.deepEqual(await createEndpoint(config), row);
    const [sql, values] = query.mock.calls[0].arguments;
    assert.match(sql, /INSERT INTO endpoints \(name, url, http_method, interval_ms, timeout_ms, expected_status_code, latency_threshold_ms\)/);
    assert.match(sql, /VALUES \(\$1, \$2, \$3, \$4, \$5, \$6, \$7\)/);
    assert.deepEqual(values, Object.values(config));
    assert.ok(!sql.includes(config.name));
});

test('getEndpoints returns all rows ordered by id', async () => {
    const rows = [{ id: '1' }, { id: '2' }];
    const query = stubQuery(rows);
    assert.deepEqual(await getEndpoints(), rows);
    assert.equal(query.mock.calls[0].arguments[0], 'SELECT * FROM endpoints ORDER BY id');
});

test('getEndpointById binds the id and returns a row or null', async () => {
    const row = { id: '9007199254740993' };
    const query = stubQuery([row]);
    assert.deepEqual(await getEndpointById(row.id), row);
    assert.deepEqual(query.mock.calls[0].arguments, [
        'SELECT * FROM endpoints WHERE id = $1', [row.id]
    ]);
    query.mock.mockImplementation(async () => ({ rows: [] }));
    assert.equal(await getEndpointById('2'), null);
});

test('getEnabledEndpoints filters in SQL', async () => {
    const rows = [{ id: '1', enabled: true }];
    const query = stubQuery(rows);
    assert.deepEqual(await getEnabledEndpoints(), rows);
    assert.match(query.mock.calls[0].arguments[0], /WHERE enabled = TRUE/);
});

test('updateEndpoint binds only supplied columns and preserves false and null', async () => {
    const row = { id: '1', enabled: false, request_body: null, health_status: 'HEALTHY' };
    const query = stubQuery([row]);
    assert.deepEqual(await updateEndpoint('1', { enabled: false, request_body: null }), row);
    const [sql, values] = query.mock.calls[0].arguments;
    assert.match(sql, /SET enabled = \$1, request_body = \$2\s+WHERE id = \$3/);
    assert.ok(!sql.includes('health_status'));
    assert.deepEqual(values, [false, null, '1']);
    query.mock.mockImplementation(async () => ({ rows: [] }));
    assert.equal(await updateEndpoint('2', { enabled: false }), null);
});

test('configuration writes reject identifiers, operational fields and unknown keys', async () => {
    const query = stubQuery();
    for (const field of [
        'id', 'health_status', 'active_failure_codes', 'last_completed_at',
        'last_transition_at', 'name = NULL; --'
    ]) {
        const config = { [field]: 'value' };
        await assert.rejects(createEndpoint(config), TypeError);
        await assert.rejects(updateEndpoint('1', config), TypeError);
    }
    assert.equal(query.mock.callCount(), 0);
});

test('configuration writes reject empty, invalid and undefined inputs', async () => {
    const query = stubQuery();
    for (const config of [null, [], {}, { name: undefined }]) {
        await assert.rejects(createEndpoint(config), TypeError);
        await assert.rejects(updateEndpoint('1', config), TypeError);
    }
    assert.equal(query.mock.callCount(), 0);
});

test('deleteEndpoint binds the id and returns the deleted row or null', async () => {
    const row = { id: '1', enabled: false };
    const query = stubQuery([row]);
    assert.deepEqual(await deleteEndpoint('1'), row);
    assert.deepEqual(query.mock.calls[0].arguments, [
        'DELETE FROM endpoints WHERE id = $1 RETURNING *', ['1']
    ]);
    query.mock.mockImplementation(async () => ({ rows: [] }));
    assert.equal(await deleteEndpoint('2'), null);
});

test('deleteEndpoint propagates database deletion restriction errors', async () => {
    const error = Object.assign(new Error('Endpoint has an active execution'), {
        code: '23514'
    });
    mock.method(pool, 'query', async () => { throw error; });
    await assert.rejects(deleteEndpoint('1'), (actual) => actual === error);
});
