const {
  getDatabase,
  markVideoUnplayable,
  UNPLAYABLE_PLAYER_ERROR_CODES,
} = require('./song-cache');

const MAX_BODY_BYTES = 1024;
const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function parseJsonBody(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

async function readJsonBody(request) {
  if (request.body !== undefined) {
    if (Buffer.isBuffer(request.body)) {
      if (request.body.length > MAX_BODY_BYTES) return null;
      return parseJsonBody(request.body.toString('utf8'));
    }
    return parseJsonBody(request.body);
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return parseJsonBody(Buffer.concat(chunks).toString('utf8'));
}

function createPlaybackErrorHandler({
  getDatabaseImpl = getDatabase,
  markVideoUnplayableImpl = markVideoUnplayable,
} = {}) {
  return async function playbackErrorHandler(request, response) {
    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' });
      response.end();
      return;
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      console.error('Could not read YouTube playback error report:', error);
      sendJson(response, 400, { error: { message: 'Invalid YouTube playback error report.' } });
      return;
    }
    if (!body
      || typeof body.videoId !== 'string'
      || !VIDEO_ID_PATTERN.test(body.videoId)
      || !UNPLAYABLE_PLAYER_ERROR_CODES.has(body.errorCode)) {
      sendJson(response, 400, { error: { message: 'Invalid YouTube playback error report.' } });
      return;
    }

    try {
      await markVideoUnplayableImpl(
        await getDatabaseImpl(),
        body.videoId,
        body.errorCode,
      );
      sendJson(response, 200, { saved: true });
    } catch (error) {
      console.error('Could not save YouTube playback error:', error);
      sendJson(response, 500, { error: { message: 'Could not save the video playback status.' } });
    }
  };
}

module.exports = { createPlaybackErrorHandler };
