const {
  getDatabase,
  getYouTubeSearchDailyLimit,
  getYouTubeSearchUsage,
  pruneExpiredData,
} = require('./song-cache');

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function createUsageHandler({
  getDatabaseImpl = getDatabase,
  getDailyLimit = getYouTubeSearchDailyLimit,
} = {}) {
  return async function usageHandler(request, response) {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' });
      response.end();
      return;
    }

    try {
      const database = await getDatabaseImpl();
      const now = new Date();
      await pruneExpiredData(database, now);
      const usage = await getYouTubeSearchUsage(database, getDailyLimit(), now);
      sendJson(response, 200, usage);
    } catch (error) {
      console.error('Could not load YouTube search usage:', error);
      sendJson(response, 500, {
        error: { message: 'YouTube search usage is unavailable.' },
      });
    }
  };
}

module.exports = { createUsageHandler };
