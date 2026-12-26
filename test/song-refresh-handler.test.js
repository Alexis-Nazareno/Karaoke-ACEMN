const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createSongRefreshHandler } = require('../lib/song-refresh-handler');

function createRequest(method = 'GET', authorization) {
  return { method, headers: { authorization } };
}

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

test('protects the scheduled song refresh and reports completion', async () => {
  let refreshCalls = 0;
  const handler = createSongRefreshHandler({
    getDatabaseImpl: async () => ({}),
    getCronSecret: () => 'test-secret',
    isVercel: () => true,
    refreshSongsImpl: async ({ database }) => {
      assert.deepEqual(database, {});
      refreshCalls += 1;
      return { status: 'completed', refreshed: 4, removed: 1, requests: 1 };
    },
  });
  const unauthorizedResponse = createResponse();

  await handler(createRequest(), unauthorizedResponse);
  assert.equal(unauthorizedResponse.statusCode, 401);
  assert.equal(refreshCalls, 0);

  const response = createResponse();
  await handler(createRequest('GET', 'Bearer test-secret'), response);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).refreshed, 4);
  assert.equal(refreshCalls, 1);
});

test('requires CRON_SECRET in the Vercel environment', async () => {
  const handler = createSongRefreshHandler({
    isVercel: () => true,
    getCronSecret: () => '',
  });
  const response = createResponse();

  await handler(createRequest(), response);

  assert.equal(response.statusCode, 503);
  assert.match(JSON.parse(response.body).error.message, /CRON_SECRET/);
});
