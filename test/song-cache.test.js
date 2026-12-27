const assert = require('node:assert/strict');
const { afterEach, beforeEach, test } = require('node:test');
const { createClient } = require('@libsql/client');
const {
  CACHE_TTL_MS,
  blockYouTubeUntilQuotaReset,
  getRecentSearch,
  getDatabaseConfig,
  getPacificDateKey,
  initializeDatabase,
  getSearchPagination,
  getYouTubeSearchDailyLimit,
  getYouTubeSearchUsage,
  listSongs,
  markVideoUnplayable,
  nextYouTubeQuotaReset,
  normalizeQuery,
  pruneExpiredData,
  reserveYouTubeSearch,
  reserveYouTubeSearchCall,
  saveSearchPage,
  saveSongs,
  searchLibrary,
  UNPLAYABLE_VIDEO_TTL_MS,
} = require('../lib/song-cache');
const { createSearchHandler } = require('../lib/search-handler');
const { createLibraryHandler } = require('../lib/library-handler');
const { createUsageHandler } = require('../lib/usage-handler');
const { createPlaybackErrorHandler } = require('../lib/playback-error-handler');

let database;

beforeEach(async () => {
  database = createClient({ url: 'file::memory:' });
  await initializeDatabase(database);
});

afterEach(async () => {
  await database.close();
});

function createRequest(url) {
  return { method: 'GET', url, headers: { host: 'localhost' } };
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

test('selects Turso only when both settings are present', () => {
  assert.equal(getDatabaseConfig({
    TURSO_DATABASE_URL: 'libsql://example.turso.io',
    TURSO_AUTH_TOKEN: 'test-token',
  }).mode, 'turso');
  assert.equal(getDatabaseConfig({ TURSO_DATABASE_URL: 'libsql://example.turso.io' }).mode, 'local');
  assert.equal(getDatabaseConfig({ TURSO_AUTH_TOKEN: 'test-token' }).mode, 'local');
  assert.equal(getDatabaseConfig({}).mode, 'local');
});

test('normalizes a query and returns matching library songs without calling YouTube', async () => {
  assert.equal(normalizeQuery('  OPM   Karaoke  '), 'opm karaoke');
  await saveSongs(database, [{
    videoId: 'video-1',
    title: 'OPM Karaoke Medley',
    channelName: 'Kanta Channel',
    thumbnailUrl: 'https://example.test/thumb.jpg',
  }]);
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async () => {
      youtubeCalls += 1;
      throw new Error('Unexpected YouTube call');
    },
  });
  const response = createResponse();

  await handler(createRequest('/api/search?q=%20OPM%20%20KARAOKE%20'), response);

  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(payload.source, 'library');
  assert.equal(payload.items[0].id.videoId, 'video-1');
  assert.equal(payload.canSearchYouTube, true);
  assert.equal(youtubeCalls, 0);
});

test('shows a visitor-friendly message when online search is unavailable', async () => {
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => null,
  });
  const response = createResponse();

  await handler(createRequest('/api/search?q=Unavailable%20song'), response);

  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 503);
  assert.equal(payload.error.errors[0].reason, 'missingApiKey');
  assert.match(payload.error.message, /saved songs/i);
  assert.doesNotMatch(payload.error.message, /YOUTUBE_API_KEY|\.env|Google Cloud/i);
});

test('records confirmed player errors and excludes blocked videos without another search call', async () => {
  const blockedSong = {
    videoId: 'sfGPBUBw8AQ',
    title: 'Bruised and Scarred Karaoke',
    channelName: 'Karaoke Channel',
    thumbnailUrl: '',
  };
  const availableSong = {
    videoId: 'available123',
    title: 'Bruised and Scarred Karaoke Version',
    channelName: 'Another Karaoke Channel',
    thumbnailUrl: '',
  };
  await saveSongs(database, [blockedSong, availableSong]);
  await saveSearchPage(
    database,
    'bruised and scarred',
    'relevance',
    0,
    [blockedSong, availableSong],
    null,
  );
  await reserveYouTubeSearch(database, 'bruised and scarred');

  const reportHandler = createPlaybackErrorHandler({
    getDatabaseImpl: async () => database,
  });
  const reportResponse = createResponse();
  await reportHandler({
    method: 'POST',
    body: { videoId: blockedSong.videoId, errorCode: 150 },
  }, reportResponse);

  assert.equal(reportResponse.statusCode, 200);
  assert.deepEqual(
    (await searchLibrary(database, 'bruised and scarred')).map((song) => song.video_id),
    [availableSong.videoId],
  );

  let youtubeCalls = 0;
  const searchHandler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async () => {
      youtubeCalls += 1;
      throw new Error('A cached query must not trigger another YouTube search');
    },
  });
  const searchResponse = createResponse();
  await searchHandler(createRequest('/api/search?q=bruised%20and%20scarred'), searchResponse);

  const searchPayload = JSON.parse(searchResponse.body);
  assert.equal(searchPayload.source, 'library');
  assert.deepEqual(searchPayload.items.map((item) => item.id.videoId), [availableSong.videoId]);
  assert.equal(youtubeCalls, 0);

  const explicitSearchHandler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async () => {
      youtubeCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            id: { videoId: blockedSong.videoId },
            snippet: {
              title: blockedSong.title,
              channelTitle: blockedSong.channelName,
              thumbnails: { medium: { url: '' } },
            },
          }],
        }),
      };
    },
  });
  const explicitSearchResponse = createResponse();
  await explicitSearchHandler(
    createRequest('/api/search?q=another%20karaoke%20query&source=youtube'),
    explicitSearchResponse,
  );
  const explicitSearchPayload = JSON.parse(explicitSearchResponse.body);
  assert.deepEqual(explicitSearchPayload.items, []);
  assert.match(explicitSearchPayload.message, /hidden/);
  assert.equal(youtubeCalls, 1);
});

test('expires confirmed playback blocks after 30 days', async () => {
  await saveSongs(database, [{
    videoId: 'released123',
    title: 'Back Again Karaoke',
    channelName: 'Karaoke Channel',
    thumbnailUrl: '',
  }]);
  const reportedAt = new Date('2026-01-01T00:00:00.000Z');
  await markVideoUnplayable(database, 'released123', 150, reportedAt);

  const afterExpiry = new Date(reportedAt.getTime() + UNPLAYABLE_VIDEO_TTL_MS + 1);
  assert.equal((await searchLibrary(database, 'back again karaoke', 150, afterExpiry)).length, 1);
});

test('rejects invalid playback error reports', async () => {
  let databaseCalls = 0;
  const handler = createPlaybackErrorHandler({
    getDatabaseImpl: async () => {
      databaseCalls += 1;
      return database;
    },
  });
  const response = createResponse();

  await handler({
    method: 'POST',
    body: { videoId: 'not-a-youtube-id', errorCode: 150 },
  }, response);

  assert.equal(response.statusCode, 400);
  assert.equal(databaseCalls, 0);
});

test('matches all query terms and handles unpunctuated contractions', async () => {
  await saveSongs(database, [
    {
      videoId: 'unrelated-love',
      title: 'The Greatest Love of All Karaoke',
      channelName: 'Clean Audio',
      thumbnailUrl: '',
    },
    {
      videoId: 'unrelated-you',
      title: 'Keep On Loving You Karaoke',
      channelName: 'SongHaus Karaoke',
      thumbnailUrl: '',
    },
    {
      videoId: 'wanted-song',
      title: "I Don't Love You - My Chemical Romance Karaoke",
      channelName: 'Rock Karaoke',
      thumbnailUrl: '',
    },
  ]);

  const results = await searchLibrary(database, 'i dont love you');

  assert.deepEqual(results.map((song) => song.video_id), ['wanted-song']);
});

test('searches YouTube when cached songs only match isolated query words', async () => {
  await saveSongs(database, [
    {
      videoId: 'unrelated-love',
      title: 'The Greatest Love of All Karaoke',
      channelName: 'Clean Audio',
      thumbnailUrl: '',
    },
    {
      videoId: 'unrelated-you',
      title: 'Keep On Loving You Karaoke',
      channelName: 'SongHaus Karaoke',
      thumbnailUrl: '',
    },
  ]);
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async () => {
      youtubeCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            id: { videoId: 'wanted-song' },
            snippet: {
              title: "I Don't Love You Karaoke",
              channelTitle: 'Rock Karaoke',
              thumbnails: { medium: { url: 'https://example.test/wanted.jpg' } },
            },
          }],
        }),
      };
    },
  });
  const response = createResponse();

  await handler(createRequest('/api/search?q=i%20dont%20love%20you'), response);

  const payload = JSON.parse(response.body);
  assert.equal(payload.source, 'youtube');
  assert.equal(payload.items[0].id.videoId, 'wanted-song');
  assert.equal(youtubeCalls, 1);
});

test('fetches YouTube search pages on demand, caches them, and stops after 150 results', async () => {
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async (url) => {
      youtubeCalls += 1;
      const requestUrl = new URL(url);
      assert.equal(requestUrl.searchParams.get('maxResults'), '50');
      const pageToken = requestUrl.searchParams.get('pageToken');
      const pageNumber = pageToken === null ? 1 : Number(pageToken.replace('page-', ''));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            id: { videoId: `page-song-${pageNumber}` },
            snippet: {
              title: `Page Test Song ${pageNumber}`,
              channelTitle: 'Karaoke Channel',
              thumbnails: { medium: { url: `https://example.test/${pageNumber}.jpg` } },
            },
          }],
          nextPageToken: `page-${pageNumber + 1}`,
        }),
      };
    },
  });

  const firstPage = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test'), firstPage);
  const firstPayload = JSON.parse(firstPage.body);
  assert.equal(firstPayload.pagesFetched, 1);
  assert.equal(firstPayload.nextPageToken, 'page-2');
  assert.equal(youtubeCalls, 1);

  const cachedFirstPage = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test'), cachedFirstPage);
  const cachedFirstPayload = JSON.parse(cachedFirstPage.body);
  assert.equal(cachedFirstPayload.source, 'library');
  assert.equal(cachedFirstPayload.nextPageToken, 'page-2');
  assert.equal(cachedFirstPayload.pagesFetched, 1);
  assert.equal(youtubeCalls, 1);

  const secondPage = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test&pageToken=page-2'), secondPage);
  const secondPayload = JSON.parse(secondPage.body);
  assert.equal(secondPayload.pagesFetched, 2);
  assert.equal(secondPayload.nextPageToken, 'page-3');
  assert.equal(youtubeCalls, 2);

  const thirdPage = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test&pageToken=page-3'), thirdPage);
  const thirdPayload = JSON.parse(thirdPage.body);
  assert.equal(thirdPayload.pagesFetched, 3);
  assert.equal(thirdPayload.nextPageToken, null);
  assert.equal(youtubeCalls, 3);

  const fourthPage = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test&pageToken=page-3'), fourthPage);
  assert.equal(fourthPage.statusCode, 409);
  assert.equal(youtubeCalls, 3);

  const cachedSongs = await searchLibrary(database, 'page test');
  assert.deepEqual(cachedSongs.map((song) => song.video_id), [
    'page-song-1',
    'page-song-2',
    'page-song-3',
  ]);
  assert.equal((await getSearchPagination(database, 'page test')).pages_fetched, 3);

  const cachedSearch = createResponse();
  await handler(createRequest('/api/search?q=Page%20Test'), cachedSearch);
  const cachedPayload = JSON.parse(cachedSearch.body);
  assert.equal(cachedPayload.source, 'library');
  assert.equal(cachedPayload.items.length, 3);
  assert.equal(cachedPayload.nextPageToken, null);
  assert.equal(youtubeCalls, 3);
});

test('loads current-year popular karaoke results and caches each featured month separately', async () => {
  const youtubeRequests = [];
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      youtubeRequests.push(requestUrl);
      const pageToken = requestUrl.searchParams.get('pageToken');
      const videoId = pageToken ? 'featured-page-2' : `featured-${youtubeRequests.length}`;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [{
            id: { videoId },
            snippet: {
              title: 'Popular 2026 Karaoke Hit',
              channelTitle: 'Karaoke Channel',
              thumbnails: { medium: { url: `https://example.test/${videoId}.jpg` } },
            },
          }],
          nextPageToken: 'featured-next',
        }),
      };
    },
  });
  const firstResponse = createResponse();

  await handler(createRequest(
    '/api/search?q=2026%20karaoke%20hits&order=viewCount&featuredMonth=2026-12',
  ), firstResponse);

  const firstPayload = JSON.parse(firstResponse.body);
  assert.equal(firstResponse.statusCode, 200);
  assert.equal(firstPayload.source, 'youtube');
  assert.equal(firstPayload.nextPageToken, 'featured-next');
  assert.equal(youtubeRequests[0].searchParams.get('order'), 'viewCount');
  assert.equal(youtubeRequests[0].searchParams.get('publishedAfter'), '2025-12-31T16:00:00.000Z');
  assert.equal(youtubeRequests[0].searchParams.get('q'), '2026 karaoke hits');

  const cachedResponse = createResponse();
  await handler(createRequest(
    '/api/search?q=2026%20karaoke%20hits&order=viewCount&featuredMonth=2026-12',
  ), cachedResponse);
  assert.equal(JSON.parse(cachedResponse.body).source, 'library');
  assert.equal(youtubeRequests.length, 1);

  const nextPageResponse = createResponse();
  await handler(createRequest(
    '/api/search?q=2026%20karaoke%20hits&order=viewCount&featuredMonth=2026-12&pageToken=featured-next',
  ), nextPageResponse);
  assert.equal(JSON.parse(nextPageResponse.body).pagesFetched, 2);
  assert.equal(youtubeRequests[1].searchParams.get('publishedAfter'), '2025-12-31T16:00:00.000Z');

  const nextMonthResponse = createResponse();
  await handler(createRequest(
    '/api/search?q=2027%20karaoke%20hits&order=viewCount&featuredMonth=2027-01',
  ), nextMonthResponse);
  assert.equal(JSON.parse(nextMonthResponse.body).source, 'youtube');
  assert.equal(youtubeRequests.length, 3);
  assert.equal(youtubeRequests[2].searchParams.get('publishedAfter'), '2026-12-31T16:00:00.000Z');
});

test('lists saved songs in stable pages without calling YouTube', async () => {
  await saveSongs(database, Array.from({ length: 51 }, (_, index) => ({
    videoId: `video-${String(index).padStart(3, '0')}`,
    title: `Song ${index}`,
    channelName: 'Kanta Channel',
    thumbnailUrl: `https://example.test/${index}.jpg`,
  })));
  assert.equal((await listSongs(database, 0, 1))[0].video_id, 'video-000');

  let youtubeCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    youtubeCalls += 1;
    throw new Error('Unexpected external request');
  };
  try {
    const handler = createLibraryHandler({ getDatabaseImpl: async () => database });
    const firstPage = createResponse();
    await handler(createRequest('/api/library?offset=0'), firstPage);
    const firstPayload = JSON.parse(firstPage.body);
    assert.equal(firstPage.statusCode, 200);
    assert.equal(firstPayload.items.length, 50);
    assert.equal(firstPayload.items[0].id.videoId, 'video-000');
    assert.equal(firstPayload.hasMore, true);
    assert.equal(firstPayload.nextOffset, 50);

    const lastPage = createResponse();
    await handler(createRequest('/api/library?offset=50'), lastPage);
    const lastPayload = JSON.parse(lastPage.body);
    assert.equal(lastPayload.items.length, 1);
    assert.equal(lastPayload.items[0].id.videoId, 'video-050');
    assert.equal(lastPayload.hasMore, false);
    assert.equal(youtubeCalls, 0);
  } finally {
    global.fetch = originalFetch;
  }
});

test('saves unique YouTube results and blocks repeat searches for 30 days', async () => {
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async (url) => {
      youtubeCalls += 1;
      const requestUrl = new URL(url);
      assert.equal(requestUrl.searchParams.get('q'), 'New Artist karaoke');
      assert.equal(requestUrl.searchParams.get('maxResults'), '50');
      assert.equal(requestUrl.searchParams.get('type'), 'video');
      assert.equal(requestUrl.searchParams.get('videoEmbeddable'), 'true');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: [
            {
              id: { videoId: 'video-2' },
              snippet: {
                title: 'New Artist Karaoke',
                channelTitle: 'Karaoke Channel',
                thumbnails: { medium: { url: 'https://example.test/2.jpg' } },
              },
            },
            {
              id: { videoId: 'video-2' },
              snippet: {
                title: 'Duplicate result',
                channelTitle: 'Duplicate Channel',
                thumbnails: { medium: { url: 'https://example.test/duplicate.jpg' } },
              },
            },
          ],
        }),
      };
    },
  });
  const firstResponse = createResponse();

  await handler(createRequest('/api/search?q=New%20Artist'), firstResponse);

  const firstPayload = JSON.parse(firstResponse.body);
  assert.equal(firstPayload.source, 'youtube');
  assert.equal(firstPayload.items.length, 1);
  assert.equal(youtubeCalls, 1);
  assert.equal((await searchLibrary(database, 'new artist')).length, 1);

  const repeatResponse = createResponse();
  await handler(createRequest('/api/search?q=%20new%20%20artist%20'), repeatResponse);

  const repeatPayload = JSON.parse(repeatResponse.body);
  assert.equal(repeatPayload.source, 'library');
  assert.equal(repeatPayload.canSearchYouTube, false);
  assert.equal(repeatPayload.cooldown, true);
  assert.equal(youtubeCalls, 1);
});

test('atomically reserves a normalized query and expires query cache older than 30 days', async () => {
  const now = new Date();
  const normalizedQuery = normalizeQuery('  OPM   night ');
  const reservations = await Promise.all([
    reserveYouTubeSearch(database, normalizedQuery, now),
    reserveYouTubeSearch(database, normalizedQuery, now),
  ]);
  assert.equal(reservations.filter(Boolean).length, 1);
  assert.ok(await getRecentSearch(database, normalizedQuery, now));

  const oldDate = new Date(Date.now() - CACHE_TTL_MS - 1000);
  await saveSongs(database, [{
    videoId: 'expired-video',
    title: 'Expired OPM Karaoke',
    channelName: 'Old Channel',
    thumbnailUrl: '',
  }], oldDate);
  await database.execute({
    sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)',
    args: ['expired query', oldDate.toISOString()],
  });

  await pruneExpiredData(database);

  assert.equal((await searchLibrary(database, 'expired')).length, 1);
  assert.equal(await getRecentSearch(database, 'expired query'), null);
});

test('returns the required library fallback message when YouTube quota is exhausted', async () => {
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    fetchImpl: async () => {
      youtubeCalls += 1;
      return {
        ok: false,
        status: 403,
        json: async () => ({
          error: { errors: [{ reason: 'quotaExceeded' }] },
        }),
      };
    },
  });
  const response = createResponse();

  await handler(createRequest('/api/search?q=New%20Artist'), response);

  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(payload.youtubeUnavailable, true);
  assert.equal(
    payload.message,
    'YouTube search is unavailable for now. You can still sing songs from the library.',
  );

  const nextQueryResponse = createResponse();
  await handler(createRequest('/api/search?q=Different%20Artist'), nextQueryResponse);
  const nextQueryPayload = JSON.parse(nextQueryResponse.body);
  assert.equal(nextQueryPayload.youtubeUnavailable, true);
  assert.equal(nextQueryPayload.message, payload.message);
  assert.equal(youtubeCalls, 1);
});

test('computes YouTube quota reset at midnight Pacific in both standard and daylight time', () => {
  assert.equal(
    nextYouTubeQuotaReset(new Date('2026-12-26T11:00:00.000Z')).toISOString(),
    '2026-12-27T08:00:00.000Z',
  );
  assert.equal(
    nextYouTubeQuotaReset(new Date('2026-07-01T12:00:00.000Z')).toISOString(),
    '2026-07-02T07:00:00.000Z',
  );
});

test('tracks daily search usage by Pacific date and backfills cached result pages', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  assert.equal(getPacificDateKey(new Date('2026-12-26T07:59:59.000Z')), '2026-12-25');
  assert.equal(getPacificDateKey(new Date('2026-12-26T08:00:00.000Z')), '2026-12-26');

  await database.batch([
    {
      sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)',
      args: ['previous-pacific-day', '2026-12-26T07:59:59.000Z'],
    },
    {
      sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)',
      args: ['today-one', '2026-12-26T09:00:00.000Z'],
    },
    {
      sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)',
      args: ['today-two', '2026-12-26T10:00:00.000Z'],
    },
    {
      sql: `INSERT INTO search_pagination(
          normalized_query, order_by, next_page_token, pages_fetched, pending_page_token
        ) VALUES (?, ?, ?, ?, NULL)`,
      args: ['today-two', 'relevance', null, 2],
    },
  ], 'write');

  const usage = await getYouTubeSearchUsage(database, 5, now);
  assert.equal(usage.used, 3);
  assert.equal(usage.remaining, 2);
  assert.equal(usage.quotaBlocked, false);
  assert.equal(usage.resetsAt, '2026-12-27T08:00:00.000Z');
  assert.equal(usage.trackingScope, 'app');
});

test('reports when Google quota blocks online search separately from KANTA call usage', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  await reserveYouTubeSearchCall(database, 100, now);
  await blockYouTubeUntilQuotaReset(database, now);

  const usage = await getYouTubeSearchUsage(database, 100, now);

  assert.equal(usage.used, 1);
  assert.equal(usage.remaining, 0);
  assert.equal(usage.quotaBlocked, true);
});

test('atomically stops reserving YouTube search calls at the configured daily limit', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  assert.equal(await reserveYouTubeSearchCall(database, 2, now), 1);
  assert.equal(await reserveYouTubeSearchCall(database, 2, now), 2);
  assert.equal(await reserveYouTubeSearchCall(database, 2, now), null);
  assert.deepEqual(getYouTubeSearchDailyLimit({}), 100);
  assert.deepEqual(getYouTubeSearchDailyLimit({ YOUTUBE_SEARCH_DAILY_LIMIT: '250' }), 250);
  assert.throws(
    () => getYouTubeSearchDailyLimit({ YOUTUBE_SEARCH_DAILY_LIMIT: 'not-a-number' }),
    /positive integer/,
  );
});

test('serves app-tracked YouTube usage from the usage API without exposing credentials', async () => {
  const handler = createUsageHandler({
    getDatabaseImpl: async () => database,
    getDailyLimit: () => 40,
  });
  const response = createResponse();

  await handler(createRequest('/api/usage'), response);

  const payload = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(payload.limit, 40);
  assert.equal(payload.remaining, 40);
  assert.equal(payload.quotaBlocked, false);
  assert.equal(payload.trackingScope, 'app');
  assert.equal(Object.hasOwn(payload, 'token'), false);
});

test('prevents new YouTube searches when the app daily allowance is used', async () => {
  let youtubeCalls = 0;
  const handler = createSearchHandler({
    getDatabaseImpl: async () => database,
    getApiKey: () => 'configured',
    getDailyLimit: () => 1,
    fetchImpl: async () => {
      youtubeCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ items: [] }),
      };
    },
  });

  const firstResponse = createResponse();
  await handler(createRequest('/api/search?q=First%20Song'), firstResponse);
  assert.equal(JSON.parse(firstResponse.body).source, 'youtube');

  const secondResponse = createResponse();
  await handler(createRequest('/api/search?q=Second%20Song'), secondResponse);
  const payload = JSON.parse(secondResponse.body);
  assert.equal(payload.youtubeUnavailable, true);
  assert.match(payload.message, /tracked YouTube search limit/);
  assert.equal(await getRecentSearch(database, 'second song'), null);
  assert.equal(youtubeCalls, 1);
});
