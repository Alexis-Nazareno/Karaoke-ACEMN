function toYouTubeItem(song) {
  return {
    id: { videoId: song.video_id },
    snippet: {
      title: song.title,
      channelTitle: song.channel_name,
      thumbnails: {
        medium: { url: song.thumbnail_url },
      },
    },
  };
}

module.exports = { toYouTubeItem };
