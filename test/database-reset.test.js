const assert = require('node:assert/strict');
const { afterEach, beforeEach, test } = require('node:test');
const { createClient } = require('@libsql/client');
const { createDatabaseResetHandler } = require('../lib/database-reset-handler');
const { initializeDatabase, resetDatabase } = require('../lib/song-cache');

const RESET_PASSWORD = 'safe-test-password-0123456789';
const USER_CHOSEN_PASSWORD = 'my-pass-10';
const DATA_TABLES = [
  'songs',
  'songs_fts',
  'searches',
  'search_results',
  'search_pagination',
  'unplayable_videos',
  'quota_status',
  'youtube_search_usage',
  'song_refresh_runs',
];

let database;

beforeEach(async () => {
  database = createClient({ url: 'file::memory:' });
  await initializeDatabase(database);
});

afterEach(async () => {
  await database.close();
});

function createResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = headers;
    },
    end(body) {
      this.body = body || '';
    },
  };
}

function createRequest(method, body, headers = {}) {
  return {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  };
}

test('clears all KANTA data tables but preserves their schema', async () => {
  const now = '2026-12-27T00:00:00.000Z';
  await database.batch([
    {
      sql: `INSERT INTO songs(video_id, title, channel_name, thumbnail_url, last_refreshed)
        VALUES (?, ?, ?, ?, ?)`,
      args: ['resetvideo01', 'Reset test song', 'KANTA', '', now],
    },
    { sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)', args: ['test song', now] },
    { sql: 'INSERT INTO search_results(normalized_query, position, video_id) VALUES (?, ?, ?)', args: ['test song', 1, 'resetvideo01'] },
    { sql: 'INSERT INTO search_pagination(normalized_query, order_by, next_page_token, pages_fetched, pending_page_token) VALUES (?, ?, ?, ?, ?)', args: ['test song', 'relevance', 'next-page', 1, null] },
    { sql: 'INSERT INTO unplayable_videos(video_id, error_code, reported_at) VALUES (?, ?, ?)', args: ['resetvideo01', 150, now] },
    { sql: 'INSERT INTO quota_status(service, blocked_until) VALUES (?, ?)', args: ['youtube-search', now] },
    { sql: 'INSERT INTO youtube_search_usage(usage_date, calls_used) VALUES (?, ?)', args: ['2026-12-27', 3] },
    { sql: 'INSERT INTO song_refresh_runs(run_date, started_at, completed_at) VALUES (?, ?, ?)', args: ['2026-12-27', now, now] },
  ], 'write');

  await resetDatabase(database);

  for (const table of DATA_TABLES) {
    const result = await database.execute(`SELECT COUNT(*) AS count FROM ${table}`);
    assert.equal(Number(result.rows[0].count), 0, `${table} should be empty`);
  }
  const schema = await database.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'songs'");
  assert.equal(schema.rows.length, 1);
});

test('reports whether reset access is configured without exposing its password', async () => {
  const handler = createDatabaseResetHandler({
    getPassword: () => RESET_PASSWORD,
  });
  const response = createResponse();

  await handler(createRequest('GET'), response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { enabled: true });
  assert.equal(response.body.includes(RESET_PASSWORD), false);
});

test('allows a user-chosen password that meets the minimum length', async () => {
  const handler = createDatabaseResetHandler({
    getPassword: () => USER_CHOSEN_PASSWORD,
  });
  const response = createResponse();

  await handler(createRequest('GET'), response);

  assert.deepEqual(JSON.parse(response.body), { enabled: true });
});

test('disables reset when the configured password is not a valid string or is too long', async () => {
  for (const password of [null, 42, 'x'.repeat(257)]) {
    const handler = createDatabaseResetHandler({ getPassword: () => password });
    const response = createResponse();

    await handler(createRequest('GET'), response);

    assert.deepEqual(JSON.parse(response.body), { enabled: false });
  }
});

test('rejects disabled, malformed, and incorrect reset requests without touching the database', async () => {
  let databaseCalls = 0;
  const options = {
    getDatabaseImpl: async () => {
      databaseCalls += 1;
      return database;
    },
    resetDatabaseImpl: async () => assert.fail('Database must not be reset'),
  };
  const headers = { 'content-type': 'application/json' };

  const disabledHandler = createDatabaseResetHandler({ ...options, getPassword: () => 'short' });
  const disabledResponse = createResponse();
  await disabledHandler(createRequest('POST', { password: 'short' }, headers), disabledResponse);
  assert.equal(disabledResponse.statusCode, 503);

  const handler = createDatabaseResetHandler({ ...options, getPassword: () => RESET_PASSWORD });
  const wrongPasswordResponse = createResponse();
  await handler(createRequest('POST', { password: 'wrong-password' }, headers), wrongPasswordResponse);
  assert.equal(wrongPasswordResponse.statusCode, 401);

  const malformedResponse = createResponse();
  await handler(createRequest('POST', '{not json', headers), malformedResponse);
  assert.equal(malformedResponse.statusCode, 400);

  const unsupportedTypeResponse = createResponse();
  await handler(createRequest('POST', { password: RESET_PASSWORD }, { 'content-type': 'text/plain' }), unsupportedTypeResponse);
  assert.equal(unsupportedTypeResponse.statusCode, 415);
  assert.equal(databaseCalls, 0);
});

test('resets the database only after the configured password matches', async () => {
  let resetClient;
  const handler = createDatabaseResetHandler({
    getDatabaseImpl: async () => database,
    resetDatabaseImpl: async (client) => {
      resetClient = client;
    },
    getPassword: () => RESET_PASSWORD,
  });
  const response = createResponse();

  await handler(createRequest(
    'POST',
    { password: RESET_PASSWORD },
    { 'content-type': 'application/json' },
  ), response);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), { reset: true });
  assert.equal(resetClient, database);
  assert.equal(response.body.includes(RESET_PASSWORD), false);
});
