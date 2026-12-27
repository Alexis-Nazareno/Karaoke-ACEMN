const {
  SONG_DELETE_AFTER_MS,
  claimDailySongRefresh,
  completeDailySongRefresh,
  deleteSongsByVideoIds,
  deleteSongsNotRefreshedSince,
  listSongsDueForRefresh,
  pruneExpiredData,
  releaseDailySongRefresh,
  saveSongs,
  updateVideoEmbeddability,
} = require('./song-cache');

const YOUTUBE_VIDEOS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';
const VIDEO_IDS_PER_REQUEST = 50;

function normalizeVideoItems(items, requestedIds) {
  if (!Array.isArray(items)) {
    throw new Error('YouTube videos.list returned an invalid response.');
  }

  const normalized = new Map();
  for (const item of items) {
    const videoId = item?.id;
    const snippet = item?.snippet;
    if (typeof videoId !== 'string' || !requestedIds.has(videoId) || !snippet) {
      throw new Error('YouTube videos.list returned an invalid video record.');
    }
    normalized.set(videoId, {
      videoId,
      title: snippet.title || '',
      channelName: snippet.channelTitle || '',
      thumbnailUrl: snippet.thumbnails?.medium?.url
        || snippet.thumbnails?.default?.url
        || '',
      embeddable: item.status?.embeddable,
    });
  }
  return [...normalized.values()];
}

async function fetchVideoBatch(videoIds, apiKey, fetchImpl) {
  const params = new URLSearchParams({
    part: 'snippet,status',
    id: videoIds.join(','),
    key: apiKey,
  });
  let response;
  try {
    response = await fetchImpl(`${YOUTUBE_VIDEOS_ENDPOINT}?${params}`, {
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new Error('Could not connect to YouTube while refreshing saved songs.', { cause: error });
  }

  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    throw new Error('YouTube returned an invalid videos.list response.', { cause: error });
  }
  if (!response.ok) {
    const reason = payload?.error?.errors?.[0]?.reason || response.status;
    const message = payload?.error?.message || 'YouTube videos.list failed.';
    throw new Error(`YouTube videos.list failed (${reason}): ${message}`);
  }
  return normalizeVideoItems(payload.items, new Set(videoIds));
}

async function refreshSongs({
  database,
  apiKey = process.env.YOUTUBE_API_KEY?.trim(),
  fetchImpl = globalThis.fetch,
  now = new Date(),
} = {}) {
  await pruneExpiredData(database, now);
  if (!apiKey) return { status: 'skipped', reason: 'missingApiKey' };

  const run = await claimDailySongRefresh(database, now);
  if (!run) return { status: 'already-run' };

  let refreshed = 0;
  let removed = 0;
  let requests = 0;
  try {
    while (true) {
      const dueSongs = await listSongsDueForRefresh(database, now, VIDEO_IDS_PER_REQUEST);
      if (!dueSongs.length) break;

      const videoIds = dueSongs.map((song) => song.video_id);
      const songs = await fetchVideoBatch(videoIds, apiKey, fetchImpl);
      requests += 1;
      await saveSongs(database, songs, now);
      await updateVideoEmbeddability(database, songs, now);
      refreshed += songs.length;

      const foundIds = new Set(songs.map((song) => song.videoId));
      const missingIds = videoIds.filter((videoId) => !foundIds.has(videoId));
      removed += await deleteSongsByVideoIds(database, missingIds);
    }

    const staleCutoff = new Date(now.getTime() - SONG_DELETE_AFTER_MS).toISOString();
    removed += await deleteSongsNotRefreshedSince(database, staleCutoff);
    if (!await completeDailySongRefresh(database, run)) {
      throw new Error('Could not mark the daily song refresh as complete.');
    }
    return { status: 'completed', refreshed, removed, requests };
  } catch (error) {
    try {
      await releaseDailySongRefresh(database, run);
    } catch (releaseError) {
      console.error('Could not release the daily song refresh lock:', releaseError);
    }
    throw error;
  }
}

module.exports = { VIDEO_IDS_PER_REQUEST, refreshSongs };
