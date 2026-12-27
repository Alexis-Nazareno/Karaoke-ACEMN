const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const healthHandler = require('./api/health');
const libraryHandler = require('./api/library');
const searchHandler = require('./api/search');
const usageHandler = require('./api/usage');
const songRefreshHandler = require('./api/refresh-songs');
const playbackErrorHandler = require('./api/playback-error');
const databaseResetHandler = require('./api/reset-database');
const { getDatabase } = require('./lib/song-cache');
const { refreshSongs } = require('./lib/song-refresh');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 3000;
const FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/favicon.png', ['favicon.png', 'image/png']],
  ['/mic-logo.png', ['mic-logo.png', 'image/png']],
  ['/happy-party.gif', ['happy-party.gif', 'image/gif']],
]);

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

const server = http.createServer((request, response) => {
  let requestUrl;
  try {
    requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
  } catch {
    sendJson(response, 400, { error: { message: 'Invalid request URL.' } });
    return;
  }

  if (requestUrl.pathname === '/api/health') {
    healthHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/search') {
    searchHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/library') {
    libraryHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/usage') {
    usageHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/refresh-songs') {
    songRefreshHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/playback-error') {
    playbackErrorHandler(request, response);
    return;
  }
  if (requestUrl.pathname === '/api/reset-database') {
    databaseResetHandler(request, response);
    return;
  }

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' });
    response.end();
    return;
  }

  const file = FILES.get(requestUrl.pathname);
  if (!file) {
    sendJson(response, 404, { error: { message: 'Page not found.' } });
    return;
  }
  const [filename, contentType] = file;
  fs.readFile(path.join(ROOT, filename), (error, content) => {
    if (error) {
      console.error(`Could not read ${filename}:`, error);
      sendJson(response, 500, { error: { message: 'Could not load website files.' } });
      return;
    }
    response.writeHead(200, {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(request.method === 'HEAD' ? undefined : content);
  });
});

async function startServer() {
  try {
    await getDatabase();
  } catch {
    console.error('Database initialization failed. Check the configured database connection and try again.');
    process.exit(1);
  }

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Kanta is running at http://127.0.0.1:${PORT}`);
    const runSongRefresh = async () => {
      try {
        const result = await refreshSongs({ database: await getDatabase() });
        if (result.status === 'completed') {
          console.info('Daily saved-song refresh completed:', result);
        } else if (result.reason === 'missingApiKey') {
          console.info('Skipping daily saved-song refresh: YOUTUBE_API_KEY is not configured.');
        }
      } catch (error) {
        console.error('Daily saved-song refresh failed:', error);
      }
    };
    void runSongRefresh();
    const refreshTimer = setInterval(runSongRefresh, 24 * 60 * 60 * 1000);
    refreshTimer.unref();
  });
}

startServer();
