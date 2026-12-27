const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createClient } = require('@libsql/client');

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNPLAYABLE_VIDEO_TTL_MS = CACHE_TTL_MS;
const SONG_REFRESH_AFTER_MS = 25 * 24 * 60 * 60 * 1000;
const SONG_DELETE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;
const SEARCH_PAGE_SIZE = 50;
const DEFAULT_YOUTUBE_SEARCH_DAILY_LIMIT = 100;
const UNPLAYABLE_PLAYER_ERROR_CODES = new Set([100, 101, 150]);
const APOSTROPHE_CONTRACTIONS = new Set([
  'aint', 'arent', 'cant', 'couldnt', 'didnt', 'doesnt', 'dont', 'hadnt',
  'hasnt', 'havent', 'isnt', 'mustnt', 'shouldnt', 'wasnt', 'werent', 'wont',
  'wouldnt',
]);
let database;
let initialization;

function getDatabaseConfig(environment = process.env) {
  const url = environment.TURSO_DATABASE_URL?.trim();
  const authToken = environment.TURSO_AUTH_TOKEN?.trim();
  if (url && authToken) return { mode: 'turso', url, authToken };

  return {
    mode: 'local',
    databasePath: path.resolve(
      environment.KANTA_DATABASE_PATH || path.join(__dirname, '..', 'data', 'kanta.db'),
    ),
    incompleteTursoConfig: Boolean(url || authToken),
  };
}

function createDatabaseClient() {
  const config = getDatabaseConfig();
  if (config.mode === 'turso') {
    console.info('Using Turso database.');
    return createClient({ url: config.url, authToken: config.authToken });
  }

  if (config.incompleteTursoConfig) {
    console.warn('Turso requires both TURSO_DATABASE_URL and TURSO_AUTH_TOKEN; using local SQLite.');
  }
  console.info('Using local SQLite database.');
  fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  return createClient({ url: pathToFileURL(config.databasePath).href });
}

async function initializeDatabase(client) {
  const schema = [
    `CREATE TABLE IF NOT EXISTS songs (
      video_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      channel_name TEXT NOT NULL,
      thumbnail_url TEXT NOT NULL,
      last_refreshed TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS searches (
      normalized_query TEXT PRIMARY KEY,
      searched_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS search_results (
      normalized_query TEXT NOT NULL,
      position INTEGER NOT NULL,
      video_id TEXT NOT NULL,
      PRIMARY KEY(normalized_query, video_id),
      UNIQUE(normalized_query, position)
    )`,
    `CREATE TABLE IF NOT EXISTS unplayable_videos (
      video_id TEXT PRIMARY KEY,
      error_code INTEGER NOT NULL,
      reported_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS search_pagination (
      normalized_query TEXT PRIMARY KEY,
      order_by TEXT NOT NULL,
      next_page_token TEXT,
      pages_fetched INTEGER NOT NULL,
      pending_page_token TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS quota_status (
      service TEXT PRIMARY KEY,
      blocked_until TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS youtube_search_usage (
      usage_date TEXT PRIMARY KEY,
      calls_used INTEGER NOT NULL CHECK (calls_used >= 0)
    )`,
    `CREATE TABLE IF NOT EXISTS song_refresh_runs (
      run_date TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      completed_at TEXT
    )`,
    'CREATE INDEX IF NOT EXISTS searches_searched_at_idx ON searches(searched_at)',
    `CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts
      USING fts5(video_id UNINDEXED, title, channel_name)`,
    `CREATE TRIGGER IF NOT EXISTS songs_fts_insert AFTER INSERT ON songs BEGIN
      INSERT INTO songs_fts(rowid, video_id, title, channel_name)
      VALUES (new.rowid, new.video_id, new.title, new.channel_name);
    END`,
    `CREATE TRIGGER IF NOT EXISTS songs_fts_update AFTER UPDATE ON songs BEGIN
      DELETE FROM songs_fts WHERE rowid = old.rowid;
      INSERT INTO songs_fts(rowid, video_id, title, channel_name)
      VALUES (new.rowid, new.video_id, new.title, new.channel_name);
    END`,
    `CREATE TRIGGER IF NOT EXISTS songs_fts_delete AFTER DELETE ON songs BEGIN
      DELETE FROM songs_fts WHERE rowid = old.rowid;
    END`,
  ];

  for (const statement of schema) {
    await client.execute(statement);
  }

  await client.execute(`
    INSERT INTO songs_fts(rowid, video_id, title, channel_name)
    SELECT songs.rowid, songs.video_id, songs.title, songs.channel_name
    FROM songs
    WHERE NOT EXISTS (
      SELECT 1 FROM songs_fts WHERE songs_fts.rowid = songs.rowid
    )
  `);
}

async function resetDatabase(client) {
  await client.batch([
    { sql: 'DELETE FROM search_results' },
    { sql: 'DELETE FROM searches' },
    { sql: 'DELETE FROM search_pagination' },
    { sql: 'DELETE FROM unplayable_videos' },
    { sql: 'DELETE FROM quota_status' },
    { sql: 'DELETE FROM youtube_search_usage' },
    { sql: 'DELETE FROM song_refresh_runs' },
    { sql: 'DELETE FROM songs' },
    { sql: 'DELETE FROM songs_fts' },
  ], 'write');
}

async function getDatabase() {
  if (!database) database = createDatabaseClient();
  if (!initialization) {
    initialization = initializeDatabase(database).catch((error) => {
      initialization = null;
      throw error;
    });
  }
  await initialization;
  return database;
}

function normalizeQuery(query) {
  return query.trim().toLowerCase().replace(/\s+/g, ' ');
}

async function pruneExpiredData(client, now = new Date()) {
  const cutoff = new Date(now.getTime() - CACHE_TTL_MS).toISOString();
  await client.batch([
    { sql: 'DELETE FROM searches WHERE searched_at < ?', args: [cutoff] },
    { sql: `DELETE FROM search_results
      WHERE normalized_query NOT IN (SELECT normalized_query FROM searches)` },
    { sql: `DELETE FROM search_pagination
      WHERE normalized_query NOT IN (SELECT normalized_query FROM searches)` },
    {
      sql: 'DELETE FROM unplayable_videos WHERE reported_at < ?',
      args: [new Date(now.getTime() - UNPLAYABLE_VIDEO_TTL_MS).toISOString()],
    },
    { sql: 'DELETE FROM quota_status WHERE blocked_until <= ?', args: [now.toISOString()] },
  ], 'write');
}

async function listSongsDueForRefresh(client, now = new Date(), limit = 50) {
  const cutoff = new Date(now.getTime() - SONG_REFRESH_AFTER_MS).toISOString();
  const result = await client.execute({
    sql: `SELECT video_id, last_refreshed
      FROM songs
      WHERE last_refreshed < ?
      ORDER BY last_refreshed ASC, video_id ASC
      LIMIT ?`,
    args: [cutoff, limit],
  });
  return result.rows;
}

async function deleteSongsByVideoIds(client, videoIds) {
  const uniqueIds = [...new Set(videoIds)];
  if (!uniqueIds.length) return 0;
  const placeholders = uniqueIds.map(() => '?').join(', ');
  const result = await client.batch([
    {
      sql: `DELETE FROM search_results WHERE video_id IN (${placeholders})`,
      args: uniqueIds,
    },
    {
      sql: `DELETE FROM songs WHERE video_id IN (${placeholders})`,
      args: uniqueIds,
    },
  ], 'write');
  return result[1].rowsAffected;
}

async function deleteSongsNotRefreshedSince(client, cutoff) {
  const result = await client.batch([
    {
      sql: `DELETE FROM search_results
        WHERE video_id IN (
          SELECT video_id FROM songs WHERE last_refreshed < ?
        )`,
      args: [cutoff],
    },
    { sql: 'DELETE FROM songs WHERE last_refreshed < ?', args: [cutoff] },
  ], 'write');
  return result[1].rowsAffected;
}

async function claimDailySongRefresh(client, now = new Date()) {
  const runDate = now.toISOString().slice(0, 10);
  const startedAt = now.toISOString();
  const expiredLease = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const result = await client.execute({
    sql: `INSERT INTO song_refresh_runs(run_date, started_at, completed_at)
      VALUES (?, ?, NULL)
      ON CONFLICT(run_date) DO UPDATE SET
        started_at = excluded.started_at,
        completed_at = NULL
      WHERE song_refresh_runs.completed_at IS NULL
        AND song_refresh_runs.started_at < ?
      RETURNING run_date`,
    args: [runDate, startedAt, expiredLease],
  });
  return result.rows.length ? { runDate, startedAt } : null;
}

async function completeDailySongRefresh(client, run) {
  const result = await client.execute({
    sql: `UPDATE song_refresh_runs SET completed_at = ?
      WHERE run_date = ? AND started_at = ? AND completed_at IS NULL`,
    args: [new Date().toISOString(), run.runDate, run.startedAt],
  });
  return result.rowsAffected === 1;
}

async function releaseDailySongRefresh(client, run) {
  await client.execute({
    sql: `DELETE FROM song_refresh_runs
      WHERE run_date = ? AND started_at = ? AND completed_at IS NULL`,
    args: [run.runDate, run.startedAt],
  });
}

function nextYouTubeQuotaReset(now = new Date()) {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const currentParts = Object.fromEntries(
    dateFormatter.formatToParts(now).map(({ type, value }) => [type, Number(value)]),
  );
  const nextDate = new Date(Date.UTC(
    currentParts.year,
    currentParts.month - 1,
    currentParts.day + 1,
  ));
  const targetLocalMidnightAsUtc = Date.UTC(
    nextDate.getUTCFullYear(),
    nextDate.getUTCMonth(),
    nextDate.getUTCDate(),
  );
  const timeFormatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const targetParts = Object.fromEntries(
    timeFormatter.formatToParts(new Date(targetLocalMidnightAsUtc))
      .map(({ type, value }) => [type, Number(value)]),
  );
  const representedLocalTime = Date.UTC(
    targetParts.year,
    targetParts.month - 1,
    targetParts.day,
    targetParts.hour,
    targetParts.minute,
    targetParts.second,
  );
  const utcOffset = representedLocalTime - targetLocalMidnightAsUtc;
  return new Date(targetLocalMidnightAsUtc - utcOffset);
}

async function getQuotaBlockedUntil(client, now = new Date()) {
  const result = await client.execute({
    sql: 'SELECT blocked_until FROM quota_status WHERE service = ?',
    args: ['youtube'],
  });
  const blockedUntil = result.rows[0]?.blocked_until;
  if (!blockedUntil) return null;
  const resetAt = new Date(blockedUntil);
  return resetAt > now ? resetAt : null;
}

async function blockYouTubeUntilQuotaReset(client, now = new Date()) {
  const blockedUntil = nextYouTubeQuotaReset(now).toISOString();
  await client.execute({
    sql: `INSERT INTO quota_status(service, blocked_until)
      VALUES (?, ?)
      ON CONFLICT(service) DO UPDATE SET blocked_until = excluded.blocked_until`,
    args: ['youtube', blockedUntil],
  });
  return new Date(blockedUntil);
}

function getPacificDateKey(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getYouTubeSearchDailyLimit(environment = process.env) {
  const configuredLimit = environment.YOUTUBE_SEARCH_DAILY_LIMIT?.trim();
  if (!configuredLimit) return DEFAULT_YOUTUBE_SEARCH_DAILY_LIMIT;
  const limit = Number(configuredLimit);
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('YOUTUBE_SEARCH_DAILY_LIMIT must be a positive integer.');
  }
  return limit;
}

async function ensureYouTubeSearchUsageRow(client, now = new Date()) {
  const usageDate = getPacificDateKey(now);
  const existing = await client.execute({
    sql: 'SELECT calls_used FROM youtube_search_usage WHERE usage_date = ?',
    args: [usageDate],
  });
  if (existing.rows.length) return usageDate;

  const dayStart = nextYouTubeQuotaReset(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  const previousCalls = await client.execute({
    sql: `SELECT COALESCE(SUM(
        CASE WHEN search_pagination.pages_fetched > 0
          THEN search_pagination.pages_fetched
          ELSE 1
        END
      ), 0) AS calls_used
      FROM searches
      LEFT JOIN search_pagination
        ON search_pagination.normalized_query = searches.normalized_query
      WHERE searches.searched_at >= ? AND searches.searched_at <= ?`,
    args: [dayStart.toISOString(), now.toISOString()],
  });
  await client.execute({
    sql: `INSERT INTO youtube_search_usage(usage_date, calls_used)
      VALUES (?, ?)
      ON CONFLICT(usage_date) DO NOTHING`,
    args: [usageDate, Number(previousCalls.rows[0]?.calls_used) || 0],
  });
  return usageDate;
}

async function getYouTubeSearchUsage(client, limit = DEFAULT_YOUTUBE_SEARCH_DAILY_LIMIT, now = new Date()) {
  const usageDate = await ensureYouTubeSearchUsageRow(client, now);
  const result = await client.execute({
    sql: 'SELECT calls_used FROM youtube_search_usage WHERE usage_date = ?',
    args: [usageDate],
  });
  const used = Number(result.rows[0]?.calls_used) || 0;
  const quotaBlocked = Boolean(await getQuotaBlockedUntil(client, now));
  return {
    used,
    limit,
    remaining: quotaBlocked ? 0 : Math.max(0, limit - used),
    quotaBlocked,
    resetsAt: nextYouTubeQuotaReset(now).toISOString(),
    trackingScope: 'app',
  };
}

async function reserveYouTubeSearchCall(client, limit = DEFAULT_YOUTUBE_SEARCH_DAILY_LIMIT, now = new Date()) {
  const usageDate = await ensureYouTubeSearchUsageRow(client, now);
  const result = await client.execute({
    sql: `UPDATE youtube_search_usage
      SET calls_used = calls_used + 1
      WHERE usage_date = ? AND calls_used < ?
      RETURNING calls_used`,
    args: [usageDate, limit],
  });
  const callsUsed = result.rows[0]?.calls_used;
  return callsUsed === undefined ? null : Number(callsUsed);
}

async function releaseYouTubeSearchReservation(client, normalizedQuery, now = new Date()) {
  await client.execute({
    sql: 'DELETE FROM searches WHERE normalized_query = ? AND searched_at = ?',
    args: [normalizedQuery, now.toISOString()],
  });
}

async function searchLibrary(client, normalizedQuery, limit = 150, now = new Date()) {
  const unplayableCutoff = new Date(now.getTime() - UNPLAYABLE_VIDEO_TTL_MS).toISOString();
  const cachedResults = await client.execute({
    sql: `SELECT songs.video_id, songs.title, songs.channel_name, songs.thumbnail_url
      FROM search_results
      JOIN songs ON songs.video_id = search_results.video_id
      WHERE search_results.normalized_query = ?
        AND NOT EXISTS (
          SELECT 1 FROM unplayable_videos
          WHERE unplayable_videos.video_id = songs.video_id
            AND unplayable_videos.reported_at >= ?
        )
      ORDER BY search_results.position
      LIMIT ?`,
    args: [normalizedQuery, unplayableCutoff, limit],
  });
  if (cachedResults.rows.length) return cachedResults.rows;

  const terms = normalizedQuery.match(/[\p{L}\p{N}]+/gu) || [];
  if (!terms.length) return [];

  const matchQuery = terms
    .map((term) => {
      const quotedTerm = `"${term.replace(/"/g, '""')}"`;
      if (!APOSTROPHE_CONTRACTIONS.has(term)) return quotedTerm;
      const contractionStem = `"${term.slice(0, -1)}" AND "t"`;
      return `(${quotedTerm} OR (${contractionStem}))`;
    })
    .join(' AND ');
  const result = await client.execute({
    sql: `SELECT songs.video_id, songs.title, songs.channel_name, songs.thumbnail_url
      FROM songs
      JOIN songs_fts ON songs_fts.rowid = songs.rowid
      WHERE songs_fts MATCH ?
        AND NOT EXISTS (
          SELECT 1 FROM unplayable_videos
          WHERE unplayable_videos.video_id = songs.video_id
            AND unplayable_videos.reported_at >= ?
        )
      ORDER BY bm25(songs_fts), songs.last_refreshed DESC
      LIMIT ?`,
    args: [matchQuery, unplayableCutoff, limit],
  });
  return result.rows;
}

async function excludeUnplayableVideos(client, songs, now = new Date()) {
  if (!songs.length) return songs;
  const placeholders = songs.map(() => '?').join(', ');
  const cutoff = new Date(now.getTime() - UNPLAYABLE_VIDEO_TTL_MS).toISOString();
  const result = await client.execute({
    sql: `SELECT video_id FROM unplayable_videos
      WHERE reported_at >= ? AND video_id IN (${placeholders})`,
    args: [cutoff, ...songs.map((song) => song.videoId)],
  });
  const unplayableIds = new Set(result.rows.map((row) => row.video_id));
  return songs.filter((song) => !unplayableIds.has(song.videoId));
}

async function markVideoUnplayable(client, videoId, errorCode, now = new Date()) {
  if (!UNPLAYABLE_PLAYER_ERROR_CODES.has(errorCode)) {
    throw new Error('Unsupported YouTube player error code.');
  }
  await client.execute({
    sql: `INSERT INTO unplayable_videos(video_id, error_code, reported_at)
      VALUES (?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET
        error_code = excluded.error_code,
        reported_at = excluded.reported_at`,
    args: [videoId, errorCode, now.toISOString()],
  });
}

async function updateVideoEmbeddability(client, videos, now = new Date()) {
  const embeddableIds = videos
    .filter((video) => video.embeddable === true)
    .map((video) => video.videoId);
  const blockedVideos = videos.filter((video) => video.embeddable === false);
  const statements = [];

  if (embeddableIds.length) {
    const placeholders = embeddableIds.map(() => '?').join(', ');
    statements.push({
      sql: `DELETE FROM unplayable_videos WHERE video_id IN (${placeholders})`,
      args: embeddableIds,
    });
  }

  const reportedAt = now.toISOString();
  for (const video of blockedVideos) {
    statements.push({
      sql: `INSERT INTO unplayable_videos(video_id, error_code, reported_at)
        VALUES (?, 150, ?)
        ON CONFLICT(video_id) DO UPDATE SET
          error_code = excluded.error_code,
          reported_at = excluded.reported_at`,
      args: [video.videoId, reportedAt],
    });
  }

  if (statements.length) await client.batch(statements, 'write');
}

async function getSearchPagination(client, normalizedQuery) {
  const result = await client.execute({
    sql: `SELECT order_by, next_page_token, pages_fetched, pending_page_token
      FROM search_pagination
      WHERE normalized_query = ?`,
    args: [normalizedQuery],
  });
  return result.rows[0] || null;
}

async function reserveSearchPage(client, normalizedQuery, order, pageToken) {
  const result = await client.execute({
    sql: `UPDATE search_pagination
      SET pending_page_token = ?
      WHERE normalized_query = ?
        AND order_by = ?
        AND next_page_token = ?
        AND pages_fetched < 3
        AND pending_page_token IS NULL
      RETURNING pages_fetched`,
    args: [pageToken, normalizedQuery, order, pageToken],
  });
  const pagesFetched = result.rows[0]?.pages_fetched;
  return pagesFetched === undefined ? null : Number(pagesFetched);
}

async function saveSearchPage(client, normalizedQuery, order, pageNumber, songs, nextPageToken) {
  const statements = songs.map((song, index) => ({
    sql: `INSERT INTO search_results(normalized_query, position, video_id)
      VALUES (?, ?, ?)
      ON CONFLICT(normalized_query, video_id) DO NOTHING`,
    args: [normalizedQuery, pageNumber * SEARCH_PAGE_SIZE + index, song.videoId],
  }));
  statements.push({
    sql: `INSERT INTO search_pagination(
        normalized_query, order_by, next_page_token, pages_fetched, pending_page_token
      ) VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(normalized_query) DO UPDATE SET
        order_by = excluded.order_by,
        next_page_token = excluded.next_page_token,
        pages_fetched = excluded.pages_fetched,
        pending_page_token = NULL`,
    args: [normalizedQuery, order, nextPageToken, pageNumber + 1],
  });
  await client.batch(statements, 'write');
}

async function releaseSearchPage(client, normalizedQuery, pageToken) {
  await client.execute({
    sql: `UPDATE search_pagination
      SET pending_page_token = NULL
      WHERE normalized_query = ? AND pending_page_token = ?`,
    args: [normalizedQuery, pageToken],
  });
}

async function listSongs(client, offset = 0, limit = 50) {
  const unplayableCutoff = new Date(Date.now() - UNPLAYABLE_VIDEO_TTL_MS).toISOString();
  const result = await client.execute({
    sql: `SELECT video_id, title, channel_name, thumbnail_url
      FROM songs
      WHERE NOT EXISTS (
        SELECT 1 FROM unplayable_videos
        WHERE unplayable_videos.video_id = songs.video_id
          AND unplayable_videos.reported_at >= ?
      )
      ORDER BY last_refreshed DESC, video_id ASC
      LIMIT ? OFFSET ?`,
    args: [unplayableCutoff, limit, offset],
  });
  return result.rows;
}

async function getRecentSearch(client, normalizedQuery, now = new Date()) {
  const result = await client.execute({
    sql: 'SELECT searched_at FROM searches WHERE normalized_query = ?',
    args: [normalizedQuery],
  });
  const searchedAt = result.rows[0]?.searched_at;
  if (!searchedAt) return null;

  const expiresAt = new Date(new Date(searchedAt).getTime() + CACHE_TTL_MS);
  return expiresAt > now ? expiresAt : null;
}

async function reserveYouTubeSearch(client, normalizedQuery, now = new Date()) {
  const searchedAt = now.toISOString();
  const cutoff = new Date(now.getTime() - CACHE_TTL_MS).toISOString();
  const result = await client.execute({
    sql: `INSERT INTO searches(normalized_query, searched_at)
      VALUES (?, ?)
      ON CONFLICT(normalized_query) DO UPDATE SET searched_at = excluded.searched_at
      WHERE searches.searched_at <= ?`,
    args: [normalizedQuery, searchedAt, cutoff],
  });
  return result.rowsAffected > 0;
}

async function saveSongs(client, songs, now = new Date()) {
  if (!songs.length) return;
  const lastRefreshed = now.toISOString();
  const statements = songs.map((song) => ({
    sql: `INSERT INTO songs(video_id, title, channel_name, thumbnail_url, last_refreshed)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(video_id) DO UPDATE SET
        title = excluded.title,
        channel_name = excluded.channel_name,
        thumbnail_url = excluded.thumbnail_url,
        last_refreshed = excluded.last_refreshed`,
    args: [
      song.videoId,
      song.title,
      song.channelName,
      song.thumbnailUrl,
      lastRefreshed,
    ],
  }));
  await client.batch(statements, 'write');
}

module.exports = {
  CACHE_TTL_MS,
  DEFAULT_YOUTUBE_SEARCH_DAILY_LIMIT,
  SEARCH_PAGE_SIZE,
  SONG_DELETE_AFTER_MS,
  SONG_REFRESH_AFTER_MS,
  UNPLAYABLE_PLAYER_ERROR_CODES,
  UNPLAYABLE_VIDEO_TTL_MS,
  blockYouTubeUntilQuotaReset,
  claimDailySongRefresh,
  completeDailySongRefresh,
  deleteSongsByVideoIds,
  deleteSongsNotRefreshedSince,
  excludeUnplayableVideos,
  getDatabase,
  getDatabaseConfig,
  getPacificDateKey,
  getQuotaBlockedUntil,
  getRecentSearch,
  getSearchPagination,
  getYouTubeSearchDailyLimit,
  getYouTubeSearchUsage,
  initializeDatabase,
  listSongs,
  listSongsDueForRefresh,
  markVideoUnplayable,
  nextYouTubeQuotaReset,
  normalizeQuery,
  pruneExpiredData,
  reserveYouTubeSearch,
  reserveSearchPage,
  reserveYouTubeSearchCall,
  releaseDailySongRefresh,
  releaseSearchPage,
  releaseYouTubeSearchReservation,
  resetDatabase,
  saveSearchPage,
  saveSongs,
  searchLibrary,
  updateVideoEmbeddability,
};
