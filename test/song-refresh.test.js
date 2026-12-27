const assert = require('node:assert/strict');
const { afterEach, beforeEach, test } = require('node:test');
const { createClient } = require('@libsql/client');
const {
  SONG_DELETE_AFTER_MS,
  SONG_REFRESH_AFTER_MS,
  deleteSongsNotRefreshedSince,
  initializeDatabase,
  listSongsDueForRefresh,
  pruneExpiredData,
  saveSongs,
  searchLibrary,
  updateVideoEmbeddability,
} = require('../lib/song-cache');
const { VIDEO_IDS_PER_REQUEST, refreshSongs } = require('../lib/song-refresh');

const DAY_MS = 24 * 60 * 60 * 1000;
let database;

beforeEach(async () => {
  database = createClient({ url: 'file::memory:' });
  await initializeDatabase(database);
});

afterEach(async () => {
  await database.close();
});

async function addSong(videoId, lastRefreshed) {
  await saveSongs(database, [{
    videoId,
    title: `Original title ${videoId}`,
    channelName: 'Old channel',
    thumbnailUrl: 'https://example.test/old.jpg',
  }], lastRefreshed);
}

test('prunes expired search data during scheduled maintenance without a YouTube key', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  const expiredAt = new Date(now.getTime() - 31 * DAY_MS).toISOString();
  await database.execute({
    sql: 'INSERT INTO searches(normalized_query, searched_at) VALUES (?, ?)',
    args: ['expired search', expiredAt],
  });
  await database.execute({
    sql: 'INSERT INTO search_results(normalized_query, position, video_id) VALUES (?, ?, ?)',
    args: ['expired search', 0, 'stale-video'],
  });

  const result = await refreshSongs({ database, apiKey: '', now });

  assert.deepEqual(result, { status: 'skipped', reason: 'missingApiKey' });
  assert.equal((await database.execute({
    sql: 'SELECT normalized_query FROM searches WHERE normalized_query = ?',
    args: ['expired search'],
  })).rows.length, 0);
  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM search_results WHERE video_id = ?',
    args: ['stale-video'],
  })).rows.length, 0);
});

function refreshedVideo(videoId, embeddable = true) {
  return {
    id: videoId,
    status: { embeddable },
    snippet: {
      title: `Refreshed title ${videoId}`,
      channelTitle: 'Updated channel',
      thumbnails: { medium: { url: `https://example.test/${videoId}.jpg` } },
    },
  };
}

test('refreshes overdue songs through videos.list in batches of at most 50', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  const oldDate = new Date(now.getTime() - 26 * DAY_MS);
  const oldestDate = new Date(now.getTime() - 31 * DAY_MS);
  for (let index = 0; index < 52; index += 1) {
    await addSong(`old-${String(index).padStart(2, '0')}`, oldDate);
  }
  await addSong('missing-video', new Date(now.getTime() - 29 * DAY_MS));
  await addSong('over-30-but-present', oldestDate);
  await addSong('exactly-25-days', new Date(now.getTime() - SONG_REFRESH_AFTER_MS));
  await addSong('recent-video', new Date(now.getTime() - 24 * DAY_MS));

  const requests = [];
  const result = await refreshSongs({
    database,
    apiKey: 'test-key',
    now,
    fetchImpl: async (url) => {
      const requestUrl = new URL(url);
      const ids = requestUrl.searchParams.get('id').split(',');
      requests.push({
        path: requestUrl.pathname,
        ids,
        part: requestUrl.searchParams.get('part'),
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          items: ids
            .filter((id) => id !== 'missing-video')
            .map((id) => refreshedVideo(id)),
        }),
      };
    },
  });

  assert.deepEqual(result, { status: 'completed', refreshed: 53, removed: 1, requests: 2 });
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ path, ids }) => path.endsWith('/videos') && ids.length <= VIDEO_IDS_PER_REQUEST));
  assert.ok(requests.every(({ part }) => part === 'snippet,status'));
  assert.deepEqual(requests.map(({ ids }) => ids.length), [50, 4]);
  assert.equal((await searchLibrary(database, 'refreshed title old 00'))[0].video_id, 'old-00');
  assert.equal((await searchLibrary(database, 'original title old 00')).length, 0);

  const refreshed = await database.execute({
    sql: 'SELECT last_refreshed FROM songs WHERE video_id = ?',
    args: ['over-30-but-present'],
  });
  assert.equal(refreshed.rows[0].last_refreshed, now.toISOString());
  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM songs WHERE video_id = ?',
    args: ['missing-video'],
  })).rows.length, 0);
  assert.equal((await database.execute({
    sql: 'SELECT last_refreshed FROM songs WHERE video_id = ?',
    args: ['exactly-25-days'],
  })).rows[0].last_refreshed, new Date(now.getTime() - SONG_REFRESH_AFTER_MS).toISOString());
  assert.equal((await listSongsDueForRefresh(database, now)).length, 0);

  const secondRun = await refreshSongs({
    database,
    apiKey: 'test-key',
    now,
    fetchImpl: async () => {
      throw new Error('The daily refresh must not run twice.');
    },
  });
  assert.deepEqual(secondRun, { status: 'already-run' });
});

test('hides videos YouTube reports as non-embeddable and clears the block when restored', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  await addSong('blocked-video', new Date(now.getTime() - 26 * DAY_MS));

  const refresh = (at, embeddable) => refreshSongs({
    database,
    apiKey: 'test-key',
    now: at,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: [refreshedVideo('blocked-video', embeddable)] }),
    }),
  });

  await refresh(now, false);
  assert.equal((await searchLibrary(database, 'refreshed title blocked')).length, 0);
  assert.equal((await database.execute({
    sql: 'SELECT error_code FROM unplayable_videos WHERE video_id = ?',
    args: ['blocked-video'],
  })).rows[0].error_code, 150);

  const nextDay = new Date(now.getTime() + DAY_MS);
  await database.execute({
    sql: 'UPDATE songs SET last_refreshed = ? WHERE video_id = ?',
    args: [new Date(nextDay.getTime() - 26 * DAY_MS).toISOString(), 'blocked-video'],
  });
  await refresh(nextDay, true);

  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM unplayable_videos WHERE video_id = ?',
    args: ['blocked-video'],
  })).rows.length, 0);
  assert.equal((await searchLibrary(database, 'refreshed title blocked'))[0].video_id, 'blocked-video');
});

test('does not prune old songs except by the explicit 30-day song cleanup', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  const olderThan30Days = new Date(now.getTime() - SONG_DELETE_AFTER_MS - 1);
  const exactly30Days = new Date(now.getTime() - SONG_DELETE_AFTER_MS);
  await addSong('old-song', olderThan30Days);
  await addSong('exactly-30-days', exactly30Days);

  await pruneExpiredData(database, now);
  assert.equal((await searchLibrary(database, 'old song'))[0].video_id, 'old-song');

  const deleted = await deleteSongsNotRefreshedSince(
    database,
    new Date(now.getTime() - SONG_DELETE_AFTER_MS).toISOString(),
  );
  assert.equal(deleted, 1);
  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM songs WHERE video_id = ?',
    args: ['old-song'],
  })).rows.length, 0);
  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM songs WHERE video_id = ?',
    args: ['exactly-30-days'],
  })).rows.length, 1);
});

test('leaves songs intact and permits retry if videos.list fails', async () => {
  const now = new Date('2026-12-26T12:00:00.000Z');
  await addSong('retry-song', new Date(now.getTime() - 31 * DAY_MS));

  await assert.rejects(
    refreshSongs({
      database,
      apiKey: 'test-key',
      now,
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        json: async () => ({ error: { message: 'Temporary service issue.' } }),
      }),
    }),
    /videos\.list failed/,
  );
  assert.equal((await database.execute({
    sql: 'SELECT video_id FROM songs WHERE video_id = ?',
    args: ['retry-song'],
  })).rows.length, 1);

  const retry = await refreshSongs({
    database,
    apiKey: 'test-key',
    now,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ items: [refreshedVideo('retry-song')] }),
    }),
  });
  assert.equal(retry.status, 'completed');
  assert.equal(retry.refreshed, 1);
});
