const { getDatabase, listSongs, pruneExpiredData } = require('./song-cache');
const { toYouTubeItem } = require('./song-response');

const PAGE_SIZE = 50;

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function createLibraryHandler({ getDatabaseImpl = getDatabase } = {}) {
  return async function libraryHandler(request, response) {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' });
      response.end();
      return;
    }

    const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const offset = Number(requestUrl.searchParams.get('offset') || 0);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      sendJson(response, 400, { error: { message: 'Invalid song library page.' } });
      return;
    }

    try {
      const database = await getDatabaseImpl();
      await pruneExpiredData(database);
      const songs = await listSongs(database, offset, PAGE_SIZE + 1);
      const page = songs.slice(0, PAGE_SIZE);
      sendJson(response, 200, {
        items: page.map(toYouTubeItem),
        hasMore: songs.length > PAGE_SIZE,
        nextOffset: offset + page.length,
      });
    } catch (error) {
      console.error('Could not load song library:', error);
      sendJson(response, 500, {
        error: { message: 'The song library is unavailable. Try again later.' },
      });
    }
  };
}

module.exports = { createLibraryHandler };
