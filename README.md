# Kanta — Videoke Night

A responsive karaoke web app with a Node.js backend. It searches YouTube karaoke videos, plays them in the YouTube player, and keeps a local queue and favorites list.

## Run it

1. Install Node.js 22.9 or newer.
2. Open a terminal in this folder.
3. Run `npm install`.
4. Run `npm start`.
5. Open `http://localhost:3000` in your browser.

No build step is needed. Do not open `index.html` directly; the app uses its local server for API requests.

## Connect song search

1. Create or choose a project in the [Google Cloud Console](https://console.cloud.google.com/).
2. Enable **YouTube Data API v3** and create an API key.
3. In PowerShell, copy `.env.example` to `.env` with `Copy-Item .env.example .env`, then open `.env` and set `YOUTUBE_API_KEY=your_key_here`.
4. Stop and restart the server with `npm start`.
5. Restrict the key to the YouTube Data API and monitor its quota.

The backend reads the key from the environment and proxies search requests to YouTube; the key is not sent to the browser. Keep `.env` private. For a public deployment, configure API restrictions, quota monitoring, and the hosting provider's environment variables.

The header shows the remaining daily `search.list` call allowance tracked by KANTA. YouTube's default allowance is 100 calls per day, resetting at midnight Pacific Time. This is an accurate count of KANTA-tracked calls against its configured limit, not the remaining quota for the entire Google Cloud project; Google does not expose that project-wide remaining count to this app, so usage by other apps or services cannot be included. If Google approves a higher quota, set `YOUTUBE_SEARCH_DAILY_LIMIT` to that approved daily amount in `.env` and in the deployment environment. KANTA also stops making new search calls when its configured limit is reached.

## Song library and search caching

By default, the app automatically creates a local SQLite database at `data/kanta.db`. If both `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` are set in `.env`, the local app uses Turso instead. If either is missing, it uses the local file; a partial Turso configuration is logged as a warning. `npm start` loads `.env` before creating the database client, and the startup log reports the selected database without printing credentials. Missing tables are created automatically.

The **Song Search Status** dialog has a password-protected **Reset database** action. Choose your own `KANTA_RESET_PASSWORD` value (8–256 UTF-8 bytes), then set it in local `.env` and Vercel's project environment. Restart the local server after changing `.env`, and redeploy after changing Vercel environment variables. Do not commit or share your password; for a production deployment, avoid using a password you've posted in a chat. If preferred, generate a random value with `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`. Reset requires the password and typing `RESET`, then clears all KANTA song, search, playback-status, and usage data while keeping the tables. It does not delete the Turso database, browser-stored queues/favorites, or restore Google's YouTube quota. After a successful reset, KANTA opens the now-empty song library.

Search first checks the full-text song library; matching results are shown without contacting YouTube, with a **Search YouTube** button for an explicit refresh. Results show **Saved** for database matches and **New** for videos just fetched from YouTube. Home automatically shows karaoke videos uploaded during the current Philippine calendar year, sorted by YouTube view count as a popularity estimate. The first Home visit in a new month can use one `search.list` call; later visits use the monthly results cached in the database. View count is only a proxy for popularity, not a measure of how often people sing a song. The **Song library** page lists saved songs directly from the database, 50 at a time, without making YouTube requests. New YouTube searches fetch 50 embeddable videos first; **Next** fetches another page only when requested, up to 150 results and three search calls total. Results are deduplicated by video ID and all fetched pages are cached. The initial normalized query cannot be searched again for 30 days, but its saved continuation pages remain available. Expired search-cache records are cleaned up by the daily maintenance job, rather than during normal page requests.

The top search indicator shows KANTA's own reserved YouTube `search.list` API calls, not the number of typed search terms or the full Google Cloud project quota. Cached results and the saved library use no search calls; each newly fetched YouTube results page reserves one. Calls made by other apps on the same Google project are not included. The indicator separately reports when Google has blocked online search for quota exhaustion.

Saved songs are not removed by regular cache cleanup just for being old. Once daily, KANTA checks songs last refreshed more than 25 days ago with YouTube `videos.list`, in batches of up to 50 video IDs per request (not `search.list`). Available videos have their title, channel, thumbnail, and refresh timestamp updated; confirmed non-embeddable videos are hidden from search and the song library, and IDs no longer returned by YouTube are removed. Songs still not refreshed after 30 days are also eligible for deletion. The local server checks on startup and every 24 hours; Vercel runs `/api/refresh-songs` daily at 09:00 UTC. Set a private `CRON_SECRET` in Vercel so the scheduled endpoint accepts only authenticated cron requests. This maintenance uses `videos.list` quota and does not consume YouTube search-call quota.

Vercel is configured without a framework preset so the root-level browser assets remain static files and only the `/api` handlers run as functions. When deployed to Vercel, set `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `YOUTUBE_API_KEY`, and `KANTA_RESET_PASSWORD` in the project environment, and set `CRON_SECRET` for the scheduled song refresh. The health indicator checks the database and whether the API key is configured; it does not make a quota-consuming YouTube request.

Run `npm test` to check the cache behavior. After `npm start`, the startup log shows whether Turso or local SQLite was selected. `http://localhost:3000/api/health` checks the configured database without searching YouTube.

Search results, channel names, and thumbnails come from YouTube Data API v3. The API returns a limited set of matching videos, not a complete licensed karaoke catalog; availability, embed permissions, and new-upload ordering depend on YouTube and each uploader. Video playback uses YouTube's embedded player.

If YouTube reports that a video is unavailable or its uploader blocks embedding, KANTA explains the problem in the player and offers **Back to songs**. KANTA does not open the YouTube website or silently substitute another video. A video whose uploader disables embedding cannot be made playable inside KANTA; confirmed playback errors are hidden from the song library and saved search results for 30 days.

Selecting a song opens an immersive karaoke player and requests YouTube captions when available. Lyrics are not supplied by the YouTube Data API; they are usually part of the karaoke video itself. Captions depend on each video's availability.

Queue and favorites are stored locally in the current browser. Search results show large thumbnails with separate add-to-queue and play-next actions. On smaller screens, the navigation collapses and the queue opens as a bottom drawer; use **Start queue** when songs are queued and playback is stopped.

Use the animated sun/moon switch beside the search field to change themes. The selected theme is saved in the browser, and the switch respects the operating system's reduced-motion setting.
