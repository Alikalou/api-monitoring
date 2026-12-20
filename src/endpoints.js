import { pool } from './db.js';

const configurationFields = new Set([
    'name',
    'url',
    'http_method',
    'request_headers',
    'request_body',
    'enabled',
    'interval_ms',
    'timeout_ms',
    'expected_status_code',
    'latency_threshold_ms',
    'expected_response_format'
]);

// Only these column names may be interpolated into SQL.
function configurationEntries(config) {
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
        throw new TypeError('Endpoint configuration must be an object');
    }

    const entries = Object.entries(config);

    if (entries.length === 0) {
        throw new TypeError('Endpoint configuration must not be empty');
    }

    for (const [field, value] of entries) {
        if (!configurationFields.has(field)) {
            throw new TypeError(`Invalid endpoint configuration field: ${field}`);
        }

        if (value === undefined) {
            throw new TypeError(`Undefined value for endpoint configuration field: ${field}`);
        }
    }

    return entries;
}

export async function createEndpoint(config) {
    const entries = configurationEntries(config);
    const columns = entries.map(([field]) => field).join(', ');
    const placeholders = entries.map((_, index) => `$${index + 1}`).join(', ');
    const values = entries.map(([, value]) => value);

    // Omitted columns retain their database defaults.
    const { rows } = await pool.query(
        `INSERT INTO endpoints (${columns})
         VALUES (${placeholders})
         RETURNING *`,
        values
    );

    return rows[0];
}

export async function getEndpoints() {
    const { rows } = await pool.query(
        'SELECT * FROM endpoints ORDER BY id'
    );

    return rows;
}

export async function getEndpointById(id) {
    const { rows } = await pool.query(
        'SELECT * FROM endpoints WHERE id = $1',
        [id]
    );

    return rows[0] ?? null;
}

export async function getEnabledEndpoints() {
    const { rows } = await pool.query(
        'SELECT * FROM endpoints WHERE enabled = TRUE ORDER BY id'
    );

    return rows;
}

export async function updateEndpoint(id, changes) {
    const entries = configurationEntries(changes);
    const assignments = entries
        .map(([field], index) => `${field} = $${index + 1}`)
        .join(', ');
    const values = entries.map(([, value]) => value);
    values.push(id);

    const { rows } = await pool.query(
        `UPDATE endpoints
         SET ${assignments}
         WHERE id = $${values.length}
         RETURNING *`,
        values
    );

    return rows[0] ?? null;
}

export async function deleteEndpoint(id) {
    // The database trigger rejects deletion of enabled or active endpoints.
    // Operator confirmation belongs to the Management API.
    const { rows } = await pool.query(
        'DELETE FROM endpoints WHERE id = $1 RETURNING *',
        [id]
    );

    return rows[0] ?? null;
}
