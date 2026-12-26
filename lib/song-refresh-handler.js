const { getDatabase } = require('./song-cache');
const { refreshSongs } = require('./song-refresh');

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function createSongRefreshHandler({
  getDatabaseImpl = getDatabase,
  refreshSongsImpl = refreshSongs,
  getCronSecret = () => process.env.CRON_SECRET?.trim(),
  isVercel = () => Boolean(process.env.VERCEL),
} = {}) {
  return async function songRefreshHandler(request, response) {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' });
      response.end();
      return;
    }

    const secret = getCronSecret();
    if (isVercel() && !secret) {
      sendJson(response, 503, {
        error: { message: 'Configure CRON_SECRET before enabling the scheduled song refresh.' },
      });
      return;
    }
    if (secret && request.headers.authorization !== `Bearer ${secret}`) {
      sendJson(response, 401, { error: { message: 'Unauthorized.' } });
      return;
    }

    try {
      const database = await getDatabaseImpl();
      const result = await refreshSongsImpl({ database });
      sendJson(response, 200, result);
    } catch (error) {
      console.error('Daily saved-song refresh failed:', error);
      sendJson(response, 500, {
        error: { message: 'Saved songs could not be refreshed. The next scheduled run can retry.' },
      });
    }
  };
}

module.exports = { createSongRefreshHandler };
