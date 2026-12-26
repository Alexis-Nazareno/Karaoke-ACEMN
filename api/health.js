const { getDatabase, getQuotaBlockedUntil, pruneExpiredData } = require('../lib/song-cache');

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

module.exports = async function healthHandler(request, response) {
  if (request.method !== 'GET') {
    response.writeHead(405, { Allow: 'GET' });
    response.end();
    return;
  }

  try {
    const database = await getDatabase();
    await pruneExpiredData(database);
    const youtubeConfigured = Boolean(process.env.YOUTUBE_API_KEY?.trim());
    const quotaBlocked = Boolean(await getQuotaBlockedUntil(database));
    sendJson(response, 200, {
      youtubeConfigured,
      youtubeReady: youtubeConfigured && !quotaBlocked,
      reason: !youtubeConfigured ? 'missingApiKey' : quotaBlocked ? 'quotaExceeded' : 'configured',
    });
  } catch (error) {
    console.error('Could not initialize song library:', error);
    sendJson(response, 500, {
      error: { message: 'The song library is unavailable. Check the database configuration and try again.' },
    });
  }
};
