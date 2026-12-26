const {
  getDatabase,
  getQuotaBlockedUntil,
  getRecentSearch,
  getSearchPagination,
  normalizeQuery,
  pruneExpiredData,
  reserveYouTubeSearch,
  reserveYouTubeSearchCall,
  reserveSearchPage,
  releaseSearchPage,
  releaseYouTubeSearchReservation,
  saveSearchPage,
  saveSongs,
  searchLibrary,
  blockYouTubeUntilQuotaReset,
  getYouTubeSearchDailyLimit,
  getYouTubeSearchUsage,
  excludeUnplayableVideos,
} = require('./song-cache');
const { toYouTubeItem } = require('./song-response');

const QUOTA_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded']);
const QUOTA_MESSAGE = 'YouTube search is unavailable for now. You can still sing songs from the library.';
const DAILY_LIMIT_MESSAGE = 'KANTA has reached its tracked YouTube search limit for today. You can still sing songs from the library.';
const SEARCH_UNAVAILABLE_MESSAGE = 'Online song search is temporarily unavailable. You can still use your saved songs.';
const MAX_YOUTUBE_SEARCH_PAGES = 3;

function cooldownMessage(hasLibrarySongs) {
  const baseMessage = 'YouTube was already searched for this query in the last 30 days.';
  return `${baseMessage} ${hasLibrarySongs
    ? 'Showing saved songs from the library.'
    : 'Try another query or browse the song library.'}`;
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

function readReason(payload) {
  return payload?.error?.errors?.[0]?.reason;
}

function normalizeYouTubeResults(items = []) {
  const videos = new Map();
  for (const item of items) {
    const videoId = item?.id?.videoId;
    const snippet = item?.snippet;
    if (!videoId || !snippet || videos.has(videoId)) continue;
    videos.set(videoId, {
      videoId,
      title: snippet.title || '',
      channelName: snippet.channelTitle || '',
      thumbnailUrl: snippet.thumbnails?.medium?.url || snippet.thumbnails?.default?.url || '',
    });
  }
  return [...videos.values()];
}

function libraryResponse(response, songs, options = {}) {
  sendJson(response, 200, {
    items: songs.map(toYouTubeItem),
    source: 'library',
    canSearchYouTube: options.canSearchYouTube === true,
    cooldown: options.cooldown === true,
    youtubeUnavailable: options.youtubeUnavailable === true,
    nextPageToken: options.nextPageToken || null,
    pagesFetched: options.pagesFetched || 0,
    message: options.message || '',
  });
}

function paginationOptions(pagination, canSearchYouTube = true) {
  const pagesFetched = Number(pagination?.pages_fetched) || 0;
  return {
    nextPageToken: canSearchYouTube
      && pagesFetched < MAX_YOUTUBE_SEARCH_PAGES
      && !pagination?.pending_page_token
      ? pagination?.next_page_token
      : null,
    pagesFetched,
  };
}

function createSearchHandler({
  getDatabaseImpl = getDatabase,
  fetchImpl = globalThis.fetch,
  getApiKey = () => process.env.YOUTUBE_API_KEY?.trim(),
  getDailyLimit = getYouTubeSearchDailyLimit,
} = {}) {
  return async function searchHandler(request, response) {
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' });
      response.end();
      return;
    }

    const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const query = (requestUrl.searchParams.get('q') || '').trim();
    const order = requestUrl.searchParams.get('order') || 'relevance';
    const forceYouTube = requestUrl.searchParams.get('source') === 'youtube';
    const pageToken = requestUrl.searchParams.get('pageToken');
    const featuredMonth = requestUrl.searchParams.get('featuredMonth');
    if (!query || query.length > 200) {
      sendJson(response, 400, {
        error: { message: 'Enter a search term between 1 and 200 characters.' },
      });
      return;
    }
    if (!['relevance', 'date', 'viewCount'].includes(order)) {
      sendJson(response, 400, { error: { message: 'Unsupported search order.' } });
      return;
    }
    if (featuredMonth && (!/^\d{4}-(0[1-9]|1[0-2])$/.test(featuredMonth) || order !== 'viewCount')) {
      sendJson(response, 400, { error: { message: 'Invalid featured song period.' } });
      return;
    }
    if (pageToken && pageToken.length > 2000) {
      sendJson(response, 400, { error: { message: 'Invalid YouTube search page.' } });
      return;
    }

    const normalizedQuery = normalizeQuery(featuredMonth
      ? `home-featured-${featuredMonth}`
      : query);
    let pageReservation;
    try {
      const database = await getDatabaseImpl();
      const now = new Date();
      await pruneExpiredData(database, now);
      const dailyLimit = getDailyLimit();
      const usage = await getYouTubeSearchUsage(database, dailyLimit, now);
      const librarySongs = await searchLibrary(database, normalizedQuery);
      const recentSearch = await getRecentSearch(database, normalizedQuery, now);
      const quotaBlockedUntil = await getQuotaBlockedUntil(database, now);
      const apiKey = getApiKey();
      const pagination = await getSearchPagination(database, normalizedQuery);

      if (quotaBlockedUntil) {
        libraryResponse(response, librarySongs, {
          youtubeUnavailable: true,
          message: QUOTA_MESSAGE,
        });
        return;
      }

      let pageNumber = 0;
      if (pageToken) {
        if (usage.remaining === 0) {
          libraryResponse(response, [], {
            youtubeUnavailable: true,
            message: DAILY_LIMIT_MESSAGE,
          });
          return;
        }
        if (!apiKey) {
          sendJson(response, 503, {
            error: {
              errors: [{ reason: 'missingApiKey' }],
              message: SEARCH_UNAVAILABLE_MESSAGE,
            },
          });
          return;
        }
        pageNumber = await reserveSearchPage(database, normalizedQuery, order, pageToken);
        if (pageNumber === null) {
          sendJson(response, 409, {
            error: { message: 'No more YouTube result pages are available for this search.' },
          });
          return;
        }
        pageReservation = { database, normalizedQuery, pageToken };
      } else if (librarySongs.length && !forceYouTube) {
        const message = recentSearch
          ? cooldownMessage(true)
          : usage.remaining === 0
            ? DAILY_LIMIT_MESSAGE
            : !apiKey
              ? SEARCH_UNAVAILABLE_MESSAGE
              : '';
        libraryResponse(response, librarySongs, {
          canSearchYouTube: Boolean(apiKey) && !recentSearch && usage.remaining > 0,
          cooldown: Boolean(recentSearch),
          ...paginationOptions(pagination, usage.remaining > 0),
          message,
        });
        return;
      }

      if (!pageToken && recentSearch) {
        libraryResponse(response, librarySongs, {
          cooldown: true,
          ...paginationOptions(pagination, usage.remaining > 0),
          message: cooldownMessage(librarySongs.length > 0),
        });
        return;
      }

      if (!apiKey) {
        if (librarySongs.length) {
          libraryResponse(response, librarySongs, {
            message: SEARCH_UNAVAILABLE_MESSAGE,
          });
          return;
        }
        sendJson(response, 503, {
          error: {
            errors: [{ reason: 'missingApiKey' }],
            message: SEARCH_UNAVAILABLE_MESSAGE,
          },
        });
        return;
      }

      if (!pageToken) {
        if (usage.remaining === 0) {
          libraryResponse(response, librarySongs, {
            youtubeUnavailable: true,
            message: DAILY_LIMIT_MESSAGE,
          });
          return;
        }
        const reserved = await reserveYouTubeSearch(database, normalizedQuery, now);
        if (!reserved) {
          const savedSongs = await searchLibrary(database, normalizedQuery);
          const savedPagination = await getSearchPagination(database, normalizedQuery);
          libraryResponse(response, savedSongs, {
            cooldown: true,
            ...paginationOptions(savedPagination, usage.remaining > 0),
            message: cooldownMessage(savedSongs.length > 0),
          });
          return;
        }
      }

      const callsUsed = await reserveYouTubeSearchCall(database, dailyLimit, now);
      if (callsUsed === null) {
        if (pageReservation) {
          await releaseSearchPage(database, normalizedQuery, pageToken);
          pageReservation = null;
        } else if (!pageToken) {
          await releaseYouTubeSearchReservation(database, normalizedQuery, now);
        }
        libraryResponse(response, pageToken ? [] : librarySongs, {
          youtubeUnavailable: true,
          message: DAILY_LIMIT_MESSAGE,
        });
        return;
      }

      const apiQuery = /\bkaraoke\b/i.test(query) ? query : `${query} karaoke`;
      const params = new URLSearchParams({
        part: 'snippet',
        q: apiQuery,
        maxResults: '50',
        type: 'video',
        videoEmbeddable: 'true',
        order,
        regionCode: 'PH',
        relevanceLanguage: 'tl',
        safeSearch: 'moderate',
        key: apiKey,
      });
      if (featuredMonth) {
        const year = Number(featuredMonth.slice(0, 4));
        params.set(
          'publishedAfter',
          new Date(Date.UTC(year, 0, 1) - 8 * 60 * 60 * 1000).toISOString(),
        );
      }
      if (pageToken) params.set('pageToken', pageToken);

      let apiResponse;
      try {
        apiResponse = await fetchImpl(`https://www.googleapis.com/youtube/v3/search?${params}`, {
          signal: AbortSignal.timeout(10_000),
        });
      } catch (error) {
        if (pageReservation) {
          await releaseSearchPage(database, normalizedQuery, pageToken);
          pageReservation = null;
        }
        console.error('YouTube search request failed:', error);
        sendJson(response, 502, {
          error: { message: 'Could not connect to the YouTube Data API. Check your internet connection.' },
        });
        return;
      }

      let payload;
      try {
        payload = await apiResponse.json();
      } catch (error) {
        if (pageReservation) {
          await releaseSearchPage(database, normalizedQuery, pageToken);
          pageReservation = null;
        }
        console.error('YouTube returned an invalid search response:', error);
        sendJson(response, 502, { error: { message: 'YouTube returned an invalid search response.' } });
        return;
      }

      const reason = readReason(payload);
      if (!apiResponse.ok && QUOTA_REASONS.has(reason)) {
        await blockYouTubeUntilQuotaReset(database, now);
        if (pageReservation) {
          await releaseSearchPage(database, normalizedQuery, pageToken);
          pageReservation = null;
        }
        libraryResponse(response, pageToken ? [] : librarySongs, {
          youtubeUnavailable: true,
          message: QUOTA_MESSAGE,
        });
        return;
      }
      if (!apiResponse.ok) {
        if (pageReservation) {
          await releaseSearchPage(database, normalizedQuery, pageToken);
          pageReservation = null;
        }
        sendJson(response, apiResponse.status, {
          error: {
            errors: [{ reason: reason || 'youtubeApiError' }],
            message: payload?.error?.message || 'YouTube search failed. Try again later.',
          },
        });
        return;
      }

      const youtubeSongs = normalizeYouTubeResults(payload.items);
      const songs = await excludeUnplayableVideos(database, youtubeSongs, now);
      await saveSongs(database, songs, now);
      const nextPageToken = pageNumber + 1 < MAX_YOUTUBE_SEARCH_PAGES
        ? payload.nextPageToken || null
        : null;
      await saveSearchPage(
        database,
        normalizedQuery,
        order,
        pageNumber,
        songs,
        nextPageToken,
      );
      pageReservation = null;
      sendJson(response, 200, {
        items: songs.map((song) => toYouTubeItem({
          video_id: song.videoId,
          title: song.title,
          channel_name: song.channelName,
          thumbnail_url: song.thumbnailUrl,
        })),
        source: 'youtube',
        canSearchYouTube: false,
        cooldown: false,
        youtubeUnavailable: false,
        nextPageToken,
        pagesFetched: pageNumber + 1,
        message: songs.length < youtubeSongs.length
          ? 'Videos that previously failed to play in KANTA were hidden. No replacement song was selected.'
          : '',
      });
    } catch (error) {
      if (pageReservation) {
        try {
          await releaseSearchPage(
            pageReservation.database,
            pageReservation.normalizedQuery,
            pageReservation.pageToken,
          );
        } catch (releaseError) {
          console.error('Could not release the pending YouTube result page:', releaseError);
        }
      }
      console.error('Song search failed:', error);
      sendJson(response, 500, {
        error: { message: 'The song library is unavailable. Try again later.' },
      });
    }
  };
}

module.exports = { createSearchHandler };
