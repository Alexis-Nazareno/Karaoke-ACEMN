const QUEUE_KEY = 'kanta.queue';
const FAVORITES_KEY = 'kanta.favorites';
const THEME_KEY = 'kanta.theme';
const LAST_SEARCH_KEY = 'kanta.last-search';
const LAST_VIEW_KEY = 'kanta.last-view';
const LAST_SONG_KEY = 'kanta.last-song';
const AUTO_ADVANCE_DELAY_MS = 5000;

const $ = (selector) => document.querySelector(selector);
const state = {
  songs: [],
  queue: readStored(QUEUE_KEY, []),
  queueDrag: null,
  favorites: readStored(FAVORITES_KEY, []),
  activeView: 'home',
  currentSong: null,
  lastSong: readStoredSong(),
  youtubeApiPromise: null,
  youtubePlayer: null,
  autoAdvanceTimer: null,
  searchTerm: '',
  searchOrder: 'relevance',
  searchTitle: '',
  searchFeaturedMonth: null,
  searchSource: 'library',
  libraryOffset: 0,
  searchPages: [],
  searchPageIndex: 0,
  searchPageToken: null,
  searchPagesFetched: 0,
  searchPageLoading: false,
  requestId: 0,
  toastTimer: null,
};

function readStored(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return Array.isArray(value) ? value : fallback;
  } catch (error) {
    console.warn(`Could not read saved ${key}.`, error);
    return fallback;
  }
}

function readStoredObject(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (error) {
    console.warn(`Could not read saved ${key}.`, error);
    return null;
  }
}

function readStoredSearch() {
  const saved = readStoredObject(LAST_SEARCH_KEY);
  if (typeof saved?.query !== 'string' || !saved.query.trim() || saved.query.length > 200) return null;
  return {
    query: saved.query.trim(),
    order: ['relevance', 'date', 'viewCount'].includes(saved.order) ? saved.order : 'relevance',
  };
}

function findGenreButton(query) {
  const normalizedQuery = query.trim().toLowerCase();
  return [...document.querySelectorAll('.genre-item')]
    .find((button) => button.dataset.query.toLowerCase() === normalizedQuery);
}

function readStoredView() {
  try {
    const view = localStorage.getItem(LAST_VIEW_KEY);
    if (['home', 'latest', 'favorites', 'library'].includes(view)) return view;
    if (view?.startsWith('genre:')) {
      if (findGenreButton(view.slice('genre:'.length))) return view;
    }
    return 'home';
  } catch (error) {
    console.warn('Could not read the saved tab.', error);
    return 'home';
  }
}

function readStoredSong() {
  const saved = readStoredObject(LAST_SONG_KEY);
  if (typeof saved?.id !== 'string' || !saved.id.trim()) return null;
  return {
    id: saved.id,
    title: typeof saved.title === 'string' ? saved.title : '',
    channel: typeof saved.channel === 'string' ? saved.channel : '',
    thumbnail: typeof saved.thumbnail === 'string' ? saved.thumbnail : '',
  };
}

function clearLastPlayedSong() {
  state.lastSong = null;
  try {
    localStorage.removeItem(LAST_SONG_KEY);
  } catch (error) {
    console.warn('Could not clear the last played song.', error);
  }
}

function clearStoredSearch() {
  try {
    localStorage.removeItem(LAST_SEARCH_KEY);
  } catch (error) {
    console.warn('Could not clear the saved search.', error);
  }
}

function escapeHTML(value = '') {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function decodeHtmlEntities(value = '') {
  return new DOMParser().parseFromString(String(value), 'text/html').body.textContent || '';
}

function applyTheme(theme, persist = true) {
  const normalizedTheme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = normalizedTheme;
  const lightMode = normalizedTheme === 'light';
  const button = $('#themeToggle');
  button.setAttribute('aria-label', `Switch to ${lightMode ? 'dark' : 'light'} mode`);
  button.title = `Switch to ${lightMode ? 'dark' : 'light'} mode`;
  button.setAttribute('aria-pressed', String(lightMode));
  $('meta[name="theme-color"]').content = lightMode ? '#f5f2f8' : '#101018';
  if (persist) localStorage.setItem(THEME_KEY, normalizedTheme);
}

function setEmpty(title, description, actionText, action = 'settings') {
  $('#emptyTitle').textContent = title;
  $('#emptyDescription').textContent = description;
  $('#emptyAction').innerHTML = `${escapeHTML(actionText)} <i data-lucide="arrow-right"></i>`;
  $('#emptyAction').dataset.action = action;
  $('#emptyState').classList.remove('hidden');
  renderIcons();
}

function renderIcons() {
  if (!window.lucide?.createIcons) {
    console.error('Lucide icons could not be loaded.');
    return;
  }
  window.lucide.createIcons({ attrs: { 'stroke-width': 2 } });
}

async function updateApiStatus() {
  try {
    const response = await fetch('/api/health');
    const status = await response.json();
    if (!response.ok) {
      throw new Error(status?.error?.message || `Server returned ${response.status}`);
    }
    const messages = {
      ready: ['Song search is ready', 'Online song search is available.', 'connected'],
      configured: ['Song search is ready', 'Online song search is available.', 'connected'],
      missingApiKey: ['Online search unavailable', 'Online song search is temporarily unavailable. You can still use your saved songs.', 'warning'],
      keyInvalid: ['Online search unavailable', 'Online song search is temporarily unavailable. You can still use your saved songs.', 'warning'],
      accessNotConfigured: ['Online search unavailable', 'Online song search is temporarily unavailable. You can still use your saved songs.', 'warning'],
      quotaExceeded: ['Daily search limit reached', 'You can still sing from your Song library. Online search will be available again after the limit resets.', 'warning'],
      dailyLimitExceeded: ['Daily search limit reached', 'You can still sing from your Song library. Online search will be available again after the limit resets.', 'warning'],
      forbidden: ['Online search unavailable', 'Online song search is temporarily unavailable. You can still use your saved songs.', 'warning'],
      networkError: ['Online search unavailable', 'Could not check online song search. You can still use your saved songs.', 'warning'],
    };
    const [label, detail, statusClass] = messages[status.reason] || (status.youtubeReady
      ? messages.ready
      : ['Online search unavailable', 'Could not check online song search. You can still use your saved songs.', 'warning']);
    $('.api-status').setAttribute('aria-label', label);
    $('.api-status').title = label;
    $('#apiStatus').textContent = label;
    $('.status-dot').classList.remove('connected', 'warning', 'error');
    $('.status-dot').classList.add(statusClass);
    $('#serverStatus').textContent = detail;
    $('#serverStatus').classList.remove('connected', 'warning', 'error');
    $('#serverStatus').classList.add(statusClass);
    return status.youtubeConfigured === true;
  } catch (error) {
    console.error('Could not check server status:', error);
    const detail = 'Could not check online song search. Please try again later.';
    $('.api-status').setAttribute('aria-label', 'Server unavailable');
    $('.api-status').title = 'Server unavailable';
    $('#apiStatus').textContent = 'Server unavailable';
    $('.status-dot').classList.remove('connected', 'warning', 'error');
    $('.status-dot').classList.add('error');
    $('#serverStatus').textContent = detail;
    $('#serverStatus').classList.remove('connected', 'warning', 'error');
    $('#serverStatus').classList.add('error');
    return false;
  }
}

async function updateSearchQuotaStatus() {
  const indicator = $('#searchQuota');
  const count = $('#searchQuotaCount');
  try {
    const response = await fetch('/api/usage');
    const usage = await response.json();
    if (!response.ok) {
      throw new Error(usage?.error?.message || `Server returned ${response.status}`);
    }
    const used = Number(usage.used);
    const remaining = Number(usage.remaining);
    const limit = Number(usage.limit);
    if (!Number.isSafeInteger(used)
      || used < 0
      || !Number.isSafeInteger(remaining)
      || remaining < 0
      || !Number.isSafeInteger(limit)
      || limit < 1
      || remaining > limit
      || typeof usage.quotaBlocked !== 'boolean'
      || remaining !== (usage.quotaBlocked ? 0 : Math.max(0, limit - used))
      || usage.trackingScope !== 'app') {
      throw new Error('The server returned invalid search usage.');
    }

    const countText = `${remaining}/${limit}`;
    if (count.textContent !== countText) {
      count.textContent = countText;
      indicator.classList.remove('quota-updated');
      requestAnimationFrame(() => indicator.classList.add('quota-updated'));
    }
    indicator.setAttribute(
      'aria-label',
      usage.quotaBlocked
        ? `KANTA online search is paused because Google reported quota exhaustion. KANTA has tracked ${used} of its ${limit} daily search calls; other apps are not included.`
        : `${remaining} searches remaining. This is KANTA's tracked YouTube API call allowance, not the total Google Cloud project quota.`,
    );
    indicator.title = usage.quotaBlocked
      ? `Google has blocked KANTA online search because of quota exhaustion. KANTA has tracked ${used} of its ${limit} daily search.list calls. Other apps using the same Google Cloud project are not included. Resets at midnight Pacific Time.`
      : `${used} of ${limit} KANTA search.list calls have been tracked; ${remaining} remain. Each newly fetched YouTube results page reserves one call; cached and library results use none. This does not include other apps using the Google Cloud project. Resets at midnight Pacific Time.`;
    indicator.classList.toggle('is-low', remaining > 0 && remaining <= Math.ceil(limit * 0.2));
    indicator.classList.toggle('is-exhausted', remaining === 0);
    indicator.classList.remove('is-unavailable', 'is-loading');
  } catch (error) {
    console.error('Could not load YouTube search usage:', error);
    count.textContent = '--/--';
    indicator.setAttribute('aria-label', 'YouTube search usage unavailable');
    indicator.title = 'Could not load KANTA-tracked search usage.';
    indicator.classList.remove('is-low', 'is-exhausted', 'is-loading');
    indicator.classList.add('is-unavailable');
  }
}

function formatDate(dateString) {
  if (!dateString) return '';
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' }).format(date);
}

function createSongCard(song) {
  const favorite = state.favorites.some((item) => item.id === song.id);
  const queued = state.queue.some((item) => item.id === song.id);
  return `<article class="song-card">
    <div class="song-visual"><button class="song-thumb" data-play="${escapeHTML(song.id)}" aria-label="Play ${escapeHTML(song.title)}">
      <img src="${escapeHTML(song.thumbnail)}" alt="" loading="lazy">
      <span class="thumb-play"><i data-lucide="play"></i></span><span class="thumb-tag">${escapeHTML(song.tag || 'Karaoke')}</span>
    </button><button class="favorite-button${favorite ? ' saved' : ''}" data-favorite="${escapeHTML(song.id)}" aria-label="${favorite ? 'Remove from favorites' : 'Add to favorites'}"><i data-lucide="heart"></i></button></div>
    <div class="song-info"><div class="song-text"><span class="song-title" title="${escapeHTML(song.title)}">${escapeHTML(song.title)}</span><span class="song-channel">${escapeHTML(song.channel)}${song.publishedAt ? ` · ${escapeHTML(formatDate(song.publishedAt))}` : ''}</span></div>
    </div><div class="song-actions">
      <button class="play-song-button" data-play="${escapeHTML(song.id)}" aria-label="Play ${escapeHTML(song.title)} now"><i data-lucide="play"></i><span>Play now</span></button>
      <button class="add-button" data-add="${escapeHTML(song.id)}"><i data-lucide="${queued ? 'check' : 'list-plus'}"></i><span>${queued ? 'In queue' : 'Add to queue'}</span></button>
      <button class="play-next-button" data-add-next="${escapeHTML(song.id)}"><i data-lucide="skip-forward"></i><span>Play next</span></button>
    </div>
  </article>`;
}

function renderSongs(songs = state.songs) {
  state.songs = songs;
  const grid = $('#songGrid');
  const visibleSongs = state.activeView === 'favorites' ? state.favorites : songs;
  grid.innerHTML = visibleSongs.map(createSongCard).join('');
  grid.classList.toggle('hidden', visibleSongs.length === 0);
  $('#resultCount').textContent = visibleSongs.length ? `${visibleSongs.length} songs` : '';
  if (visibleSongs.length) $('#emptyState').classList.add('hidden');
  renderIcons();
  renderQueue();
}

function renderQueue() {
  $('#queueCount').textContent = String(state.queue.length);
  const clearQueueButton = $('#clearQueue');
  clearQueueButton.disabled = state.queue.length === 0;
  clearQueueButton.setAttribute(
    'aria-label',
    state.queue.length ? `Clear all ${state.queue.length} queued songs` : 'Queue is empty',
  );
  clearQueueButton.title = state.queue.length
    ? `Clear all ${state.queue.length} queued songs`
    : 'Queue is empty';
  $('#queueNowLabel').textContent = state.currentSong
    ? 'Now playing'
    : state.lastSong ? 'Last played' : 'Ready to sing';
  if (state.currentSong) {
    $('#nowSong').innerHTML = `<strong>${escapeHTML(state.currentSong.title)}</strong><span>${escapeHTML(state.currentSong.channel)}</span>`;
  } else if (state.lastSong) {
    $('#nowSong').innerHTML = `<strong>${escapeHTML(state.lastSong.title)}</strong><span>Select to reopen karaoke.</span>`;
  } else {
    $('#nowSong').innerHTML = '<strong>Nothing playing</strong><span>Choose a song or start your queue.</span>';
    $('#playerFrame').innerHTML = '<div class="player-placeholder"><div class="play-mark"><i data-lucide="play"></i></div><span>Select a song to start</span></div>';
  }
  const startButton = $('#startQueue');
  startButton.classList.toggle('hidden', !state.queue.length || Boolean(state.currentSong));
  const list = $('#queueList');
  list.classList.toggle('is-empty', state.queue.length === 0);
  if (!state.queue.length) {
    list.innerHTML = '<div class="queue-empty"><i data-lucide="list-music"></i><strong>Your queue is empty</strong><span>Add songs from search results to get started.</span></div>';
  } else {
    list.innerHTML = state.queue.map((song, index) => `<div class="queue-item" data-queue-index="${index}" role="listitem" aria-posinset="${index + 1}" aria-setsize="${state.queue.length}">
      <button class="queue-drag-handle" type="button" data-queue-reorder="${index}" aria-label="Reorder ${escapeHTML(song.title)}. Use the arrow keys to move it." aria-keyshortcuts="ArrowUp ArrowDown" title="Drag to reorder or use arrow keys"><i data-lucide="grip-vertical" aria-hidden="true"></i></button>
      <img class="queue-thumb" src="${escapeHTML(song.thumbnail)}" alt="" loading="lazy">
      <div class="queue-item-info"><strong>${escapeHTML(song.title)}</strong><span>${escapeHTML(song.channel)}</span></div>
      <button class="queue-play" data-queue-play="${index}" title="Play now" aria-label="Play now"><i data-lucide="play"></i></button><button class="queue-remove" data-remove="${index}" title="Remove from queue" aria-label="Remove from queue"><i data-lucide="x"></i></button>
    </div>`).join('');
  }
  renderKaraokeQueuePreview();
  renderIcons();
}

function renderKaraokeQueuePreview() {
  const count = state.queue.length;
  $('#karaokeQueueCount').textContent = `${count} ${count === 1 ? 'song' : 'songs'} queued`;
  const preview = $('#karaokeQueuePreview');
  if (!count) {
    preview.innerHTML = '<div class="karaoke-queue-empty"><i data-lucide="list-plus"></i><div><strong>No songs queued</strong><span>Add a song from search and it will appear here.</span></div></div>';
    return;
  }

  const visibleSongs = state.queue.slice(0, 3);
  preview.innerHTML = visibleSongs.map((song, index) => `<div class="karaoke-next-song${index === 0 ? ' is-next' : ''}">
    <div class="karaoke-next-art">${song.thumbnail
      ? `<img src="${escapeHTML(song.thumbnail)}" alt="" loading="lazy">`
      : '<i data-lucide="music-2" aria-hidden="true"></i>'}</div>
    <div class="karaoke-next-info">
      <span class="karaoke-next-label">${index === 0 ? 'NEXT UP' : `#${index + 1} IN QUEUE`}</span>
      <strong title="${escapeHTML(song.title)}">${escapeHTML(song.title)}</strong>
      <small title="${escapeHTML(song.channel)}">${escapeHTML(song.channel)}</small>
    </div>
    <button class="karaoke-next-play" type="button" data-karaoke-queue-play="${index}" aria-label="Play ${escapeHTML(song.title)} now" title="Play now">
      <i data-lucide="play" aria-hidden="true"></i>
    </button>
  </div>`).join('') + (count > visibleSongs.length
    ? `<span class="karaoke-queue-more">+${count - visibleSongs.length} more in your queue</span>`
    : '');
}

function persistQueue() {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(state.queue));
  renderQueue();
  renderSongs();
}

function moveQueueItem(fromIndex, toIndex) {
  if (!Number.isInteger(fromIndex)
    || !Number.isInteger(toIndex)
    || fromIndex < 0
    || fromIndex >= state.queue.length
    || toIndex < 0
    || toIndex >= state.queue.length
    || fromIndex === toIndex) return false;

  const [song] = state.queue.splice(fromIndex, 1);
  state.queue.splice(toIndex, 0, song);
  persistQueue();
  return true;
}

function clearQueueDrag() {
  state.queueDrag = null;
  const list = $('#queueList');
  list.classList.remove('drop-at-end');
  list.querySelectorAll('.queue-item').forEach((item) => {
    item.classList.remove('is-dragging', 'drop-before', 'drop-after');
  });
}

function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove('visible'), 2400);
}

function mapVideo(item) {
  return {
    id: item.id.videoId,
    title: decodeHtmlEntities(item.snippet.title),
    channel: decodeHtmlEntities(item.snippet.channelTitle),
    thumbnail: item.snippet.thumbnails?.medium?.url || item.snippet.thumbnails?.default?.url || '',
    publishedAt: item.snippet.publishedAt,
    tag: state.searchSource === 'library' ? 'Library' : 'New',
  };
}

function clearAutoAdvanceTimer() {
  if (state.autoAdvanceTimer === null) return;
  clearTimeout(state.autoAdvanceTimer);
  state.autoAdvanceTimer = null;
}

function loadYouTubeIframeAPI() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (state.youtubeApiPromise) return state.youtubeApiPromise;

  state.youtubeApiPromise = new Promise((resolve, reject) => {
    const previousReadyCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previousReadyCallback?.();
      resolve(window.YT);
    };
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = () => {
      state.youtubeApiPromise = null;
      reject(new Error('Could not load the YouTube player API.'));
    };
    document.head.append(script);
  });
  return state.youtubeApiPromise;
}

function scheduleKaraokeEnd(songId) {
  if (state.autoAdvanceTimer !== null
    || state.currentSong?.id !== songId) return;

  showToast(state.queue.length
    ? 'Next queued song starts in 5 seconds'
    : 'Karaoke closes in 5 seconds — replay to keep singing');
  state.autoAdvanceTimer = setTimeout(() => {
    state.autoAdvanceTimer = null;
    if (state.currentSong?.id !== songId
      || !$('#karaokeDialog').open
      || $('#clearQueueDialog').open) return;
    if (state.queue.length) {
      playNextInQueue(0);
    } else {
      clearLastPlayedSong();
      $('#karaokeDialog').close();
      document.querySelector('.nav-item[data-view="home"]').click();
    }
  }, AUTO_ADVANCE_DELAY_MS);
}

function connectYouTubePlayer(iframe, songId) {
  loadYouTubeIframeAPI().then((YouTube) => {
    if (state.currentSong?.id !== songId || !iframe.isConnected) return;
    state.youtubePlayer = new YouTube.Player(iframe, {
      events: {
        onStateChange: (event) => {
          if (event.data === YouTube.PlayerState.ENDED) {
            scheduleKaraokeEnd(songId);
          } else {
            clearAutoAdvanceTimer();
          }
        },
        onError: (event) => {
          if (state.currentSong?.id !== songId || !iframe.isConnected) return;
          clearAutoAdvanceTimer();
          showPlaybackError(songId, event.data);
        },
      },
    });
  }).catch((error) => {
    state.youtubeApiPromise = null;
    if (state.currentSong?.id !== songId || !iframe.isConnected) return;
    console.error('Could not monitor YouTube playback for queue auto-advance:', error);
    showToast('Automatic next-song playback is unavailable.');
  });
}

function showPlaybackError(songId, errorCode) {
  const embedBlocked = errorCode === 101 || errorCode === 150;
  const videoUnavailable = errorCode === 100;
  const explanation = embedBlocked
    ? 'The uploader has disabled playback on other websites.'
    : videoUnavailable
      ? 'This video may have been removed, made private, or restricted.'
      : 'YouTube could not load this video in the embedded player.';
  const player = state.youtubePlayer;
  state.youtubePlayer = null;
  player?.destroy();
  $('#karaokePlayerMount').innerHTML = `<div class="karaoke-playback-error" role="alert">
    <span class="karaoke-playback-error-icon"><i data-lucide="circle-alert" aria-hidden="true"></i></span>
    <h2>This exact video can't play in KANTA</h2>
    <p>${escapeHTML(explanation)}</p>
    <div class="karaoke-playback-error-actions">
      <button id="chooseAnotherSong" type="button">Back to songs</button>
    </div>
    <small>The uploader must allow embedding for this exact video to play here.</small>
  </div>`;
  $('#chooseAnotherSong').addEventListener('click', () => $('#karaokeDialog').close());
  renderIcons();
  showToast('This exact video is not available for playback inside KANTA.');

  if (videoUnavailable || embedBlocked) {
    void saveUnplayableVideo(songId, errorCode);
  }
}

async function saveUnplayableVideo(videoId, errorCode) {
  try {
    const response = await fetch('/api/playback-error', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ videoId, errorCode }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    console.error('Could not save the unavailable YouTube video:', error);
    showToast('Could not save this playback issue; the video may appear in search again.');
  }
}

function updateSearchPagination() {
  const pageCount = state.searchPages.length;
  const canFetchAnotherPage = Boolean(state.searchPageToken) && state.searchPagesFetched < 3;
  const hasNextPage = state.searchPageIndex < pageCount - 1 || canFetchAnotherPage;
  $('#previousSearchPage').disabled = state.searchPageLoading || state.searchPageIndex === 0;
  $('#nextSearchPage').disabled = state.searchPageLoading || !hasNextPage;
  $('#searchPageLabel').textContent = canFetchAnotherPage
    ? `Page ${state.searchPageIndex + 1} of up to 3`
    : `Page ${state.searchPageIndex + 1} of ${Math.max(pageCount, 1)}`;
  $('#searchPagination').classList.toggle('hidden', pageCount < 2 && !canFetchAnotherPage);
}

function apiErrorMessage(error) {
  const reason = error?.error?.errors?.[0]?.reason;
  if (reason === 'quotaExceeded' || reason === 'dailyLimitExceeded') {
    return 'Online song search has reached its daily limit. Try again later, or sing from your Song library.';
  }
  return 'Online song search is temporarily unavailable. You can still browse and sing songs from your library.';
}

function renderMiniPlayer(song) {
  $('#playerFrame').innerHTML = `<button class="player-placeholder reopen-player" id="reopenPlayer" type="button"><span class="play-mark"><i data-lucide="play"></i></span><span>Reopen karaoke</span></button>`;
  renderIcons();
  $('#reopenPlayer').addEventListener('click', () => playSong(song));
}

function updateKaraokeFullscreenButton() {
  const dialog = $('#karaokeDialog');
  const button = $('#fullscreenKaraoke');
  const fullscreen = dialog.classList.contains('is-fullscreen')
    || document.fullscreenElement === document.documentElement
    || Boolean(document.fullscreenElement && dialog.contains(document.fullscreenElement));
  button.setAttribute('aria-pressed', String(fullscreen));
  button.setAttribute('aria-label', fullscreen ? 'Exit full screen' : 'Enter full screen');
  button.title = fullscreen ? 'Exit full screen' : 'Full screen';
  button.innerHTML = `<i data-lucide="${fullscreen ? 'minimize' : 'maximize'}" aria-hidden="true"></i>`;
  renderIcons();
}

async function searchSongs(query, order = 'relevance', source = 'library', options = {}) {
  const requestId = ++state.requestId;
  const featuredMonth = options.featuredMonth || null;
  const displayTitle = options.displayTitle || query;
  if (!featuredMonth) {
    try {
      localStorage.setItem(LAST_SEARCH_KEY, JSON.stringify({ query, order }));
    } catch (error) {
      console.warn('Could not save the last search.', error);
    }
  }
  state.searchTerm = query;
  state.searchOrder = order;
  state.searchTitle = displayTitle;
  state.searchFeaturedMonth = featuredMonth;
  state.activeView = 'search';
  state.searchPages = [];
  state.searchPageIndex = 0;
  state.searchPageToken = null;
  state.searchPagesFetched = 0;
  state.searchPageLoading = false;
  $('.chips').classList.remove('hidden');
  $('#latestButton').classList.remove('hidden');
  $('#libraryPagination').classList.add('hidden');
  $('#searchPagination').classList.add('hidden');
  $('#loadingMessage').textContent = 'Searching songs...';
  $('#loadingState').classList.remove('hidden');
  $('#songGrid').classList.add('hidden');
  $('#emptyState').classList.add('hidden');
  $('#searchYoutubeButton').classList.add('hidden');
  $('#searchNotice').textContent = '';
  try {
    const params = new URLSearchParams({ q: query, order });
    if (source === 'youtube') params.set('source', 'youtube');
    if (featuredMonth) params.set('featuredMonth', featuredMonth);
    const response = await fetch(`/api/search?${params.toString()}`);
    const data = await response.json();
    if (requestId !== state.requestId) return;
    if (!response.ok) throw data;
    state.searchSource = data.source;
    const results = (data.items || []).filter((item) => item.id?.videoId && item.snippet).map(mapVideo);
    state.searchPages = [];
    for (let index = 0; index < results.length; index += 50) {
      state.searchPages.push(results.slice(index, index + 50));
    }
    state.searchPageIndex = 0;
    state.searchPageToken = data.nextPageToken || null;
    state.searchPagesFetched = Number(data.pagesFetched) || 0;
    $('#loadingState').classList.add('hidden');
    $('#sectionTitle').textContent = displayTitle;
    state.activeView = 'search';
    const featuredNotice = featuredMonth
      ? `Videos uploaded in ${featuredMonth.slice(0, 4)}, ranked by YouTube views. Recommendations refresh monthly.`
      : '';
    $('#searchNotice').textContent = data.message || featuredNotice || (
      data.source === 'library' && results.length
        ? 'Showing songs in your library. Search YouTube for more.'
        : ''
    );
    const youtubeButton = $('#searchYoutubeButton');
    youtubeButton.classList.toggle(
      'hidden',
      Boolean(featuredMonth) || data.source !== 'library' || !results.length,
    );
    youtubeButton.disabled = data.canSearchYouTube !== true;
    youtubeButton.title = data.message || 'Search YouTube for new results';
    if (!results.length) {
      state.songs = [];
      renderSongs([]);
      updateSearchPagination();
      if (data.youtubeUnavailable) {
        setEmpty('YouTube search unavailable', data.message, 'Search again', 'search');
      } else if (data.cooldown) {
        setEmpty('Search already used recently', data.message, 'Search again', 'search');
      } else {
        setEmpty('No songs found', 'Try another title or add “karaoke” to your search.', 'Search again', 'search');
      }
      return;
    }
    renderSongs(state.searchPages[0]);
    updateSearchPagination();
  } catch (error) {
    if (requestId !== state.requestId) return;
    console.error('YouTube search request failed:', error);
    $('#loadingState').classList.add('hidden');
    $('#searchYoutubeButton').classList.add('hidden');
    $('#searchPagination').classList.add('hidden');
    $('#searchNotice').textContent = '';
    state.songs = [];
    renderSongs([]);
    setEmpty('Could not load songs', apiErrorMessage(error), 'Check search status');
    updateApiStatus();
  } finally {
    updateSearchQuotaStatus();
  }
}

async function loadNextSearchPage() {
  if (state.searchPageLoading) return;
  if (state.searchPageIndex < state.searchPages.length - 1) {
    state.searchPageIndex += 1;
    renderSongs(state.searchPages[state.searchPageIndex]);
    updateSearchPagination();
    return;
  }
  if (!state.searchPageToken || state.searchPagesFetched >= 3) return;

  const requestId = ++state.requestId;
  const pageToken = state.searchPageToken;
  state.searchPageLoading = true;
  $('#searchNotice').textContent = 'Loading the next page...';
  updateSearchPagination();
  try {
    const params = new URLSearchParams({
      q: state.searchTerm,
      order: state.searchOrder,
      pageToken,
    });
    if (state.searchFeaturedMonth) params.set('featuredMonth', state.searchFeaturedMonth);
    const response = await fetch(`/api/search?${params.toString()}`);
    const data = await response.json();
    if (requestId !== state.requestId) return;
    if (!response.ok) {
      if (response.status === 409) state.searchPageToken = null;
      throw data;
    }
    if (data.youtubeUnavailable) {
      state.searchPageToken = null;
      $('#searchNotice').textContent = data.message || 'YouTube search is unavailable for now.';
      return;
    }

    state.searchSource = data.source;
    const fetchedSongs = (data.items || [])
      .filter((item) => item.id?.videoId && item.snippet)
      .map(mapVideo);
    const existingIds = new Set(state.searchPages.flat().map((song) => song.id));
    const page = fetchedSongs.filter((song) => !existingIds.has(song.id));
    state.searchPageToken = data.nextPageToken || null;
    state.searchPagesFetched = Number(data.pagesFetched) || state.searchPagesFetched + 1;
    if (page.length) {
      state.searchPages.push(page);
      state.searchPageIndex = state.searchPages.length - 1;
      $('#searchNotice').textContent = '';
      renderSongs(page);
    } else {
      $('#searchNotice').textContent = fetchedSongs.length
        ? 'No new songs on this page. Select Next to continue.'
        : 'No more songs found.';
    }
  } catch (error) {
    if (requestId !== state.requestId) return;
    console.error('Could not load the next YouTube result page:', error);
    $('#searchNotice').textContent = error?.error?.message || 'Could not load the next page. Try again.';
  } finally {
    if (requestId === state.requestId) {
      state.searchPageLoading = false;
      updateSearchPagination();
    }
    updateSearchQuotaStatus();
  }
}

function playSong(song) {
  if (!song) return;
  clearAutoAdvanceTimer();
  if (state.youtubePlayer) {
    state.youtubePlayer.destroy();
    state.youtubePlayer = null;
  }
  state.currentSong = song;
  state.lastSong = song;
  try {
    localStorage.setItem(LAST_SONG_KEY, JSON.stringify(song));
  } catch (error) {
    console.warn('Could not save the last played song.', error);
  }
  $('#karaokePlayerMount').innerHTML = `<iframe id="karaokeVideoPlayer" src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(song.id)}?autoplay=1&rel=0&cc_load_policy=1&cc_lang_pref=tl&enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}" title="${escapeHTML(song.title)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; fullscreen" referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>`;
  connectYouTubePlayer($('#karaokeVideoPlayer'), song.id);
  $('#nowSong').innerHTML = `<strong>${escapeHTML(song.title)}</strong><span>${escapeHTML(song.channel)}</span>`;
  $('#karaokeSongTitle').textContent = song.title;
  $('#karaokeSongChannel').textContent = song.channel;
  renderMiniPlayer(song);
  if (!$('#karaokeDialog').open) $('#karaokeDialog').showModal();
  updateKaraokeFullscreenButton();
  renderQueue();
  renderIcons();
  showToast(`Now playing: ${song.title}`);
}

function toggleFavorite(song) {
  const index = state.favorites.findIndex((item) => item.id === song.id);
  if (index >= 0) {
    state.favorites.splice(index, 1);
    showToast('Removed from favorites');
  } else {
    state.favorites.push(song);
    showToast('Added to favorites');
  }
  localStorage.setItem(FAVORITES_KEY, JSON.stringify(state.favorites));
  renderSongs();
  if (state.activeView === 'favorites') showFavorites();
}

function addToQueue(song) {
  if (state.queue.some((item) => item.id === song.id)) {
    showToast('This song is already in the queue');
    return;
  }
  state.queue.push(song);
  persistQueue();
  showToast('Added to queue');
}

function playNext(song) {
  if (!song) return;
  state.queue = state.queue.filter((item) => item.id !== song.id);
  state.queue.unshift(song);
  persistQueue();
  showToast('Added to play next');
}

function playNextInQueue(index) {
  const [song] = state.queue.splice(index, 1);
  if (!song) return;
  playSong(song);
  persistQueue();
}

function findSong(id) {
  return [...state.songs, ...state.queue, ...state.favorites].find((song) => song.id === id);
}

function showFavorites() {
  setActiveNav('favorites');
  clearStoredSearch();
  state.requestId += 1;
  state.searchPageLoading = false;
  state.activeView = 'favorites';
  $('.chips').classList.remove('hidden');
  $('#latestButton').classList.remove('hidden');
  $('#libraryPagination').classList.add('hidden');
  $('#searchPagination').classList.add('hidden');
  $('#loadingState').classList.add('hidden');
  $('#searchYoutubeButton').classList.add('hidden');
  $('#searchNotice').textContent = '';
  $('#sectionTitle').textContent = 'Favorites';
  renderSongs(state.songs);
  if (!state.favorites.length) setEmpty('No favorites yet', 'Select the heart on a song to save it here.', 'Find a song', 'search');
}

async function loadSongLibrary(append = false) {
  setActiveNav('library');
  if (!append) clearStoredSearch();
  const requestId = ++state.requestId;
  const offset = append ? state.libraryOffset : 0;
  state.searchPageLoading = false;
  state.activeView = 'library';
  $('.chips').classList.add('hidden');
  $('#latestButton').classList.add('hidden');
  $('#searchYoutubeButton').classList.add('hidden');
  $('#searchPagination').classList.add('hidden');
  $('#searchNotice').textContent = '';
  $('#sectionTitle').textContent = 'Song library';
  if (!append) $('#libraryPagination').classList.add('hidden');
  $('#loadingMessage').textContent = append ? 'Loading more songs...' : 'Loading song library...';
  $('#loadingState').classList.remove('hidden');
  if (!append) {
    $('#songGrid').classList.add('hidden');
    $('#emptyState').classList.add('hidden');
  }

  const loadMoreButton = $('#libraryLoadMore');
  loadMoreButton.disabled = true;
  try {
    const response = await fetch(`/api/library?offset=${offset}`);
    const data = await response.json();
    if (requestId !== state.requestId) return;
    if (!response.ok) throw data;

    state.searchSource = 'library';
    const page = (data.items || [])
      .filter((item) => item.id?.videoId && item.snippet)
      .map(mapVideo);
    const songs = append ? [...state.songs, ...page] : page;
    const uniqueSongs = [...new Map(songs.map((song) => [song.id, song])).values()];
    state.libraryOffset = data.nextOffset;
    $('#loadingState').classList.add('hidden');
    renderSongs(uniqueSongs);
    $('#libraryPagination').classList.toggle('hidden', data.hasMore !== true);
    if (!uniqueSongs.length) {
      setEmpty('Your song library is empty', 'Songs saved from search will appear here.', 'Search songs', 'search');
    }
  } catch (error) {
    if (requestId !== state.requestId) return;
    console.error('Could not load song library:', error);
    $('#loadingState').classList.add('hidden');
    if (append) {
      $('#searchNotice').textContent = error?.error?.message || 'Could not load more songs. Try again.';
      $('#libraryPagination').classList.remove('hidden');
      return;
    }
    setEmpty(
      'Could not load song library',
      error?.error?.message || 'The saved song library is unavailable. Try again.',
      'Try again',
      'library',
    );
  } finally {
    if (requestId === state.requestId) loadMoreButton.disabled = false;
  }
}

function setActiveNav(view) {
  document.querySelectorAll('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === view));
  document.querySelectorAll('.genre-item').forEach((item) => item.classList.remove('active'));
  persistActiveTab(view);
}

function setActiveGenre(button) {
  document.querySelectorAll('.nav-item').forEach((item) => item.classList.remove('active'));
  document.querySelectorAll('.genre-item').forEach((item) => item.classList.toggle('active', item === button));
  persistActiveTab(`genre:${button.dataset.query}`);
}

function persistActiveTab(view) {
  try {
    localStorage.setItem(LAST_VIEW_KEY, view);
  } catch (error) {
    console.warn('Could not save the active tab.', error);
  }
}

function loadHomeRecommendations() {
  const now = new Date();
  const dateParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(now).map(({ type, value }) => [type, value]),
  );
  const year = dateParts.year;
  const month = dateParts.month;
  const monthLabel = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    month: 'long',
    year: 'numeric',
  }).format(now);
  searchSongs(`${year} karaoke hits`, 'viewCount', 'library', {
    featuredMonth: `${year}-${month}`,
    displayTitle: `Popular karaoke songs — ${monthLabel}`,
  });
}

let databaseResetEnabled = false;
let databaseResetInProgress = false;

function updateDatabaseResetSubmitButton() {
  const password = $('#databaseResetPassword').value;
  const confirmation = $('#databaseResetConfirmation').value;
  $('#confirmDatabaseReset').disabled = !databaseResetEnabled
    || databaseResetInProgress
    || !password
    || confirmation !== 'RESET';
}

function clearDatabaseResetForm() {
  $('#databaseResetForm').reset();
  $('#databaseResetMessage').textContent = '';
  $('#databaseResetMessage').classList.remove('error');
  updateDatabaseResetSubmitButton();
}

async function updateDatabaseResetStatus() {
  const button = $('#openDatabaseReset');
  const availability = $('#databaseResetAvailability');
  button.disabled = true;
  availability.textContent = 'Checking reset configuration...';
  try {
    const response = await fetch('/api/reset-database', {
      headers: { Accept: 'application/json' },
    });
    const status = await response.json();
    if (!response.ok) {
      throw new Error(status?.error?.message || `Server returned ${response.status}`);
    }
    databaseResetEnabled = status.enabled === true;
    availability.textContent = databaseResetEnabled
      ? 'Enabled. The server checks your password before deleting data.'
      : 'Disabled. Set KANTA_RESET_PASSWORD to your password (8+ bytes) in .env and Vercel, then restart the server.';
  } catch (error) {
    console.error('Could not check database reset configuration:', error);
    databaseResetEnabled = false;
    availability.textContent = 'Could not verify reset access. Check the server and try again.';
  } finally {
    button.disabled = !databaseResetEnabled;
    updateDatabaseResetSubmitButton();
  }
}

function openSettings() {
  setMobileNavOpen(false);
  $('#settingsDialog').showModal();
  updateApiStatus();
  updateDatabaseResetStatus();
}

const mobileNavigationMedia = window.matchMedia('(max-width: 660px)');
const mobileNavigation = $('#mainNavigation');
const mobileNavigationToggle = $('#mobileMenuToggle');
const mobileNavigationClose = $('#mobileDrawerClose');
const mobileNavigationBackdrop = $('#mobileDrawerBackdrop');

function syncMobileNavigation() {
  const isMobile = mobileNavigationMedia.matches;
  mobileNavigation.classList.remove('mobile-drawer-open');
  mobileNavigation.inert = isMobile;
  mobileNavigation.setAttribute('aria-hidden', String(isMobile));
  mobileNavigation.removeAttribute('role');
  mobileNavigation.removeAttribute('aria-modal');
  mobileNavigationToggle.setAttribute('aria-expanded', 'false');
  mobileNavigationToggle.setAttribute('aria-label', 'Open navigation menu');
  mobileNavigationBackdrop.hidden = true;
  document.body.classList.remove('mobile-nav-open');
}

function setMobileNavOpen(open, restoreFocus = false) {
  const isMobile = mobileNavigationMedia.matches;
  const isOpen = isMobile && open;
  mobileNavigation.classList.toggle('mobile-drawer-open', isOpen);
  mobileNavigation.inert = isMobile && !isOpen;
  mobileNavigation.setAttribute('aria-hidden', String(isMobile && !isOpen));
  if (isOpen) {
    mobileNavigation.setAttribute('role', 'dialog');
    mobileNavigation.setAttribute('aria-modal', 'true');
  } else {
    mobileNavigation.removeAttribute('role');
    mobileNavigation.removeAttribute('aria-modal');
  }
  mobileNavigationToggle.setAttribute('aria-expanded', String(isOpen));
  mobileNavigationToggle.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
  mobileNavigationBackdrop.hidden = !isOpen;
  document.body.classList.toggle('mobile-nav-open', isOpen);
  if (isOpen) mobileNavigationClose.focus();
  else if (restoreFocus && isMobile) mobileNavigationToggle.focus();
}

syncMobileNavigation();
mobileNavigationMedia.addEventListener('change', syncMobileNavigation);
mobileNavigationToggle.addEventListener('click', () => {
  setMobileNavOpen(mobileNavigationToggle.getAttribute('aria-expanded') !== 'true');
});
mobileNavigationClose.addEventListener('click', () => setMobileNavOpen(false, true));
mobileNavigationBackdrop.addEventListener('click', () => setMobileNavOpen(false, true));
mobileNavigation.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab' || mobileNavigationToggle.getAttribute('aria-expanded') !== 'true') return;
  const focusable = [...mobileNavigation.querySelectorAll('a[href], button:not([disabled])')];
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && mobileNavigationToggle.getAttribute('aria-expanded') === 'true') {
    setMobileNavOpen(false, true);
  }
});

$('#searchForm').addEventListener('submit', (event) => {
  event.preventDefault();
  const query = $('#searchInput').value.trim();
  if (!query) {
    $('#searchInput').focus();
    return;
  }
  setActiveNav('home');
  searchSongs(query, 'relevance');
});

$('#searchYoutubeButton').addEventListener('click', () => {
  if (!state.searchTerm) return;
  searchSongs(state.searchTerm, state.searchOrder, 'youtube', {
    featuredMonth: state.searchFeaturedMonth,
    displayTitle: state.searchTitle,
  });
});

document.querySelectorAll('[data-query]').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((chip) => chip.classList.toggle('selected', chip === button));
    $('#searchInput').value = button.dataset.query;
    if (button.classList.contains('genre-item')) {
      setActiveGenre(button);
      setMobileNavOpen(false, true);
    } else {
      setActiveNav('home');
    }
    searchSongs(button.dataset.query, 'relevance');
  });
});

$('#latestButton').addEventListener('click', () => {
  const query = $('#searchInput').value.trim() || 'karaoke OPM';
  $('#searchInput').value = query;
  searchSongs(query, 'date');
});

$('#heroSearch').addEventListener('click', () => $('#searchInput').focus());
$('#themeToggle').addEventListener('click', () => {
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
});
$('#openSettings').addEventListener('click', openSettings);
$('#topSettings').addEventListener('click', openSettings);
$('#emptyAction').addEventListener('click', (event) => {
  const action = event.currentTarget.dataset.action;
  if (action === 'search') {
    $('#searchInput').focus();
    return;
  }
  if (action === 'library') {
    loadSongLibrary();
    return;
  }
  openSettings();
});

$('#libraryLoadMore').addEventListener('click', () => loadSongLibrary(true));
$('#previousSearchPage').addEventListener('click', () => {
  if (state.searchPageIndex === 0) return;
  state.searchPageIndex -= 1;
  renderSongs(state.searchPages[state.searchPageIndex]);
  updateSearchPagination();
});
$('#nextSearchPage').addEventListener('click', loadNextSearchPage);

$('#checkServer').addEventListener('click', async () => {
  const button = $('#checkServer');
  button.disabled = true;
  try {
    await Promise.all([updateApiStatus(), updateDatabaseResetStatus()]);
  } finally {
    button.disabled = false;
  }
});

$('#openDatabaseReset').addEventListener('click', () => {
  if (!databaseResetEnabled) return;
  clearDatabaseResetForm();
  $('#databaseResetDialog').showModal();
  $('#databaseResetPassword').focus();
});
$('#cancelDatabaseReset').addEventListener('click', () => $('#databaseResetDialog').close());
$('#databaseResetDialog').addEventListener('close', clearDatabaseResetForm);
$('#databaseResetForm').addEventListener('input', updateDatabaseResetSubmitButton);
$('#databaseResetForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!databaseResetEnabled || databaseResetInProgress) return;
  if (!$('#databaseResetForm').reportValidity()) return;

  databaseResetInProgress = true;
  $('#databaseResetMessage').textContent = '';
  $('#databaseResetMessage').classList.remove('error');
  updateDatabaseResetSubmitButton();
  let resetSucceeded = false;
  try {
    const response = await fetch('/api/reset-database', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('#databaseResetPassword').value }),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result?.error?.message || `Server returned ${response.status}`);
    }
    resetSucceeded = true;
  } catch (error) {
    console.error('Could not reset KANTA database:', error);
    $('#databaseResetMessage').textContent = error.message || 'Database reset failed. Try again.';
    $('#databaseResetMessage').classList.add('error');
    $('#databaseResetPassword').value = '';
    $('#databaseResetConfirmation').value = '';
  } finally {
    databaseResetInProgress = false;
    updateDatabaseResetSubmitButton();
  }
  if (!resetSucceeded) return;

  $('#databaseResetDialog').close();
  $('#settingsDialog').close();
  try {
    await loadSongLibrary();
  } catch (error) {
    console.error('Database reset succeeded, but the song library could not be refreshed:', error);
  }
  showToast('KANTA database reset. Browser queue and favorites were kept.');
});

document.querySelectorAll('.nav-item').forEach((button) => {
  button.addEventListener('click', () => {
    setMobileNavOpen(false, true);
    setActiveNav(button.dataset.view);
    if (button.dataset.view === 'favorites') {
      showFavorites();
    } else if (button.dataset.view === 'library') {
      loadSongLibrary();
    } else if (button.dataset.view === 'latest') {
      state.activeView = 'latest';
      const query = $('#searchInput').value.trim() || 'karaoke OPM';
      $('#searchInput').value = query;
      searchSongs(query, 'date');
    } else {
      clearStoredSearch();
      state.requestId += 1;
      state.searchPageLoading = false;
      state.activeView = 'home';
      $('.chips').classList.remove('hidden');
      $('#latestButton').classList.remove('hidden');
      $('#libraryPagination').classList.add('hidden');
      $('#searchPagination').classList.add('hidden');
      $('#loadingState').classList.add('hidden');
      $('#searchYoutubeButton').classList.add('hidden');
      $('#searchNotice').textContent = '';
      loadHomeRecommendations();
    }
  });
});

$('#songGrid').addEventListener('click', (event) => {
  const playButton = event.target.closest('[data-play]');
  const addButton = event.target.closest('[data-add]');
  const playNextButton = event.target.closest('[data-add-next]');
  const favoriteButton = event.target.closest('[data-favorite]');
  if (playButton) playSong(findSong(playButton.dataset.play));
  if (addButton) {
    const song = findSong(addButton.dataset.add);
    if (song) addToQueue(song);
  }
  if (playNextButton) playNext(findSong(playNextButton.dataset.addNext));
  if (favoriteButton) {
    const song = findSong(favoriteButton.dataset.favorite);
    if (song) toggleFavorite(song);
  }
});

$('#queueList').addEventListener('click', (event) => {
  const playButton = event.target.closest('[data-queue-play]');
  const removeButton = event.target.closest('[data-remove]');
  if (playButton) {
    playNextInQueue(Number(playButton.dataset.queuePlay));
  }
  if (removeButton) {
    state.queue.splice(Number(removeButton.dataset.remove), 1);
    persistQueue();
  }
});

$('#queueList').addEventListener('keydown', (event) => {
  const handle = event.target.closest('[data-queue-reorder]');
  if (!handle || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
  const fromIndex = Number(handle.dataset.queueReorder);
  const toIndex = fromIndex + (event.key === 'ArrowUp' ? -1 : 1);
  if (toIndex < 0 || toIndex >= state.queue.length) return;

  event.preventDefault();
  const song = state.queue[fromIndex];
  if (moveQueueItem(fromIndex, toIndex)) {
    $(`#queueList [data-queue-reorder="${toIndex}"]`).focus();
    showToast(`${song.title} moved to position ${toIndex + 1}`);
  }
});

$('#queueList').addEventListener('pointerdown', (event) => {
  const handle = event.target.closest('[data-queue-reorder]');
  if (!handle || state.queueDrag || event.button !== 0) return;

  state.queueDrag = {
    pointerId: event.pointerId,
    fromIndex: Number(handle.dataset.queueReorder),
    startX: event.clientX,
    startY: event.clientY,
    active: false,
  };
  handle.setPointerCapture(event.pointerId);
});

$('#queueList').addEventListener('pointermove', (event) => {
  const drag = state.queueDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;
  if (!drag.active && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 7) return;

  if (!drag.active) {
    drag.active = true;
    $(`#queueList .queue-item[data-queue-index="${drag.fromIndex}"]`)?.classList.add('is-dragging');
  }
  event.preventDefault();
  const list = $('#queueList');
  list.querySelectorAll('.queue-item').forEach((item) => item.classList.remove('drop-before', 'drop-after'));
  const targetElement = document.elementFromPoint(event.clientX, event.clientY);
  const target = targetElement?.closest('.queue-item');
  const targetItem = target && list.contains(target) ? target : null;
  list.classList.toggle('drop-at-end', !targetItem);
  if (!targetItem) return;
  list.classList.remove('drop-at-end');
  const bounds = targetItem.getBoundingClientRect();
  targetItem.classList.add(event.clientY >= bounds.top + bounds.height / 2 ? 'drop-after' : 'drop-before');
});

$('#queueList').addEventListener('pointerup', (event) => {
  const drag = state.queueDrag;
  if (!drag || drag.pointerId !== event.pointerId) return;

  const targetElement = document.elementFromPoint(event.clientX, event.clientY);
  const possibleTarget = targetElement?.closest('.queue-item');
  const target = possibleTarget && $('#queueList').contains(possibleTarget) ? possibleTarget : null;
  let toIndex = state.queue.length - 1;
  if (target) {
    const targetIndex = Number(target.dataset.queueIndex);
    const bounds = target.getBoundingClientRect();
    const after = event.clientY >= bounds.top + bounds.height / 2;
    toIndex = targetIndex + (after ? 1 : 0);
    if (toIndex > drag.fromIndex) toIndex -= 1;
  }
  const song = state.queue[drag.fromIndex];
  clearQueueDrag();
  if (drag.active && moveQueueItem(drag.fromIndex, toIndex)) {
    showToast(`${song.title} moved to position ${toIndex + 1}`);
  }
});

$('#queueList').addEventListener('pointercancel', clearQueueDrag);

$('#karaokeQueuePreview').addEventListener('click', (event) => {
  const playButton = event.target.closest('[data-karaoke-queue-play]');
  if (playButton) playNextInQueue(Number(playButton.dataset.karaokeQueuePlay));
});

$('#closeKaraoke').addEventListener('click', () => $('#karaokeDialog').close());

$('#karaokeDialog').addEventListener('close', () => {
  const dialog = $('#karaokeDialog');
  clearAutoAdvanceTimer();
  dialog.classList.remove('is-fullscreen');
  if (document.fullscreenElement === document.documentElement
    || (document.fullscreenElement && dialog.contains(document.fullscreenElement))) {
    document.exitFullscreen().catch((error) => {
      console.error('Could not exit karaoke fullscreen:', error);
    });
  }
  if (state.youtubePlayer) {
    state.youtubePlayer.destroy();
    state.youtubePlayer = null;
  }
  $('#karaokePlayerMount').replaceChildren();
  state.currentSong = null;
  updateKaraokeFullscreenButton();
  renderQueue();
});

$('#karaokeDialog').addEventListener('cancel', (event) => {
  const dialog = $('#karaokeDialog');
  if (!dialog.classList.contains('is-fullscreen')) return;
  event.preventDefault();
  dialog.classList.remove('is-fullscreen');
  updateKaraokeFullscreenButton();
});

document.addEventListener('fullscreenchange', updateKaraokeFullscreenButton);

$('#fullscreenKaraoke').addEventListener('click', async () => {
  const dialog = $('#karaokeDialog');
  try {
    if (dialog.classList.contains('is-fullscreen')) {
      dialog.classList.remove('is-fullscreen');
    } else if (document.fullscreenElement === document.documentElement
      || (document.fullscreenElement && dialog.contains(document.fullscreenElement))) {
      await document.exitFullscreen();
    } else {
      if (document.fullscreenElement) await document.exitFullscreen();
      await document.documentElement.requestFullscreen();
    }
  } catch (error) {
    console.error('Could not enter browser fullscreen; using full-window karaoke mode:', error);
    dialog.classList.add('is-fullscreen');
    showToast('Karaoke expanded to fill the window');
  }
  updateKaraokeFullscreenButton();
});

$('#clearQueue').addEventListener('click', () => {
  if (!state.queue.length) return;
  const count = state.queue.length;
  $('#clearQueueSongCount').textContent = `${count} queued ${count === 1 ? 'song' : 'songs'}`;
  $('#clearQueueDialog').showModal();
});

$('#cancelClearQueue').addEventListener('click', () => {
  $('#clearQueueDialog').close();
});

$('#confirmClearQueue').addEventListener('click', () => {
  if (!state.queue.length) {
    $('#clearQueueDialog').close();
    return;
  }
  state.queue = [];
  persistQueue();
  $('#clearQueueDialog').close();
  showToast('Queue cleared');
});

$('#shuffleButton').addEventListener('click', () => {
  for (let index = state.queue.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [state.queue[index], state.queue[swapIndex]] = [state.queue[swapIndex], state.queue[index]];
  }
  persistQueue();
  if (state.queue.length) showToast('Queue shuffled');
});

$('#startQueue').addEventListener('click', () => playNextInQueue(0));
$('#queueDrawerToggle').addEventListener('click', (event) => {
  const expanded = event.currentTarget.getAttribute('aria-expanded') === 'true';
  event.currentTarget.setAttribute('aria-expanded', String(!expanded));
  event.currentTarget.setAttribute('aria-label', expanded ? 'Open queue' : 'Close queue');
  $('.queue-panel').classList.toggle('drawer-open', !expanded);
});

$('#searchInput').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') event.currentTarget.blur();
});

$('#copyrightYear').textContent = String(new Date().getFullYear());
applyTheme(localStorage.getItem(THEME_KEY));
renderQueue();
if (state.lastSong) renderMiniPlayer(state.lastSong);
setEmpty('Find your next song', 'Search for karaoke videos and build your queue.', 'Check search status');
updateApiStatus();
updateSearchQuotaStatus();
renderIcons();
const savedView = readStoredView();
const savedSearch = readStoredSearch();
const savedGenreButton = savedSearch ? findGenreButton(savedSearch.query) : null;
if (savedView.startsWith('genre:') || (savedView === 'home' && savedGenreButton)) {
  const genreQuery = savedView.startsWith('genre:')
    ? savedView.slice('genre:'.length)
    : savedGenreButton.dataset.query;
  const genreButton = findGenreButton(genreQuery);
  if (genreButton) {
    setActiveGenre(genreButton);
    const query = savedSearch?.query || genreQuery;
    $('#searchInput').value = query;
    searchSongs(query, savedSearch?.order || 'relevance');
  }
} else if (savedView === 'library') {
  setActiveNav('library');
  loadSongLibrary();
} else if (savedView === 'favorites') {
  setActiveNav('favorites');
  showFavorites();
} else if (savedView === 'latest') {
  setActiveNav('latest');
  const query = savedSearch?.query || $('#searchInput').value.trim() || 'karaoke OPM';
  $('#searchInput').value = query;
  searchSongs(query, savedSearch?.order || 'date');
} else if (savedSearch) {
  setActiveNav('home');
  $('#searchInput').value = savedSearch.query;
  searchSongs(savedSearch.query, savedSearch.order);
} else {
  setActiveNav('home');
  loadHomeRecommendations();
}
