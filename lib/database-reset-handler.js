const { timingSafeEqual } = require('node:crypto');
const { getDatabase, resetDatabase } = require('./song-cache');
const { readJsonBody } = require('./http-utils');

const MIN_PASSWORD_BYTES = 8;
const MAX_PASSWORD_BYTES = 256;

function getConfiguredPassword() {
  return process.env.KANTA_RESET_PASSWORD?.trim() || '';
}

function isPasswordConfigured(password) {
  if (typeof password !== 'string') return false;
  const size = Buffer.byteLength(password, 'utf8');
  return size >= MIN_PASSWORD_BYTES && size <= MAX_PASSWORD_BYTES;
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function createDatabaseResetHandler({
  getDatabaseImpl = getDatabase,
  resetDatabaseImpl = resetDatabase,
  getPassword = getConfiguredPassword,
} = {}) {
  return async function databaseResetHandler(request, response) {
    if (request.method === 'GET') {
      sendJson(response, 200, { enabled: isPasswordConfigured(getPassword()) });
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'GET, POST' });
      response.end();
      return;
    }

    const expectedPassword = getPassword();
    if (!isPasswordConfigured(expectedPassword)) {
      sendJson(response, 503, {
        error: { message: 'Database reset is disabled until KANTA_RESET_PASSWORD is configured with a password of at least 8 bytes.' },
      });
      return;
    }

    const contentType = request.headers?.['content-type'] || '';
    if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
      sendJson(response, 415, { error: { message: 'Database reset requires a JSON request.' } });
      return;
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      console.error('Could not read database reset request:', error);
      sendJson(response, 400, { error: { message: 'Invalid database reset request.' } });
      return;
    }
    if (!body
      || typeof body.password !== 'string'
      || Buffer.byteLength(body.password, 'utf8') > MAX_PASSWORD_BYTES) {
      sendJson(response, 400, { error: { message: 'Invalid database reset request.' } });
      return;
    }

    const providedPassword = Buffer.from(body.password, 'utf8');
    const expectedPasswordBuffer = Buffer.from(expectedPassword, 'utf8');
    if (providedPassword.length !== expectedPasswordBuffer.length
      || !timingSafeEqual(providedPassword, expectedPasswordBuffer)) {
      sendJson(response, 401, { error: { message: 'The database reset password is incorrect.' } });
      return;
    }

    try {
      await resetDatabaseImpl(await getDatabaseImpl());
      sendJson(response, 200, { reset: true });
    } catch (error) {
      console.error('Could not reset the KANTA database:', error);
      sendJson(response, 500, {
        error: { message: 'The KANTA database could not be reset. No success was reported.' },
      });
    }
  };
}

module.exports = { createDatabaseResetHandler };
