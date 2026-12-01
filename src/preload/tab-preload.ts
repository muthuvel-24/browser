/**
 * Muthu Browser — Tab Content Preload Script
 *
 * Runs inside web page frames in a sandboxed, context-isolated preload context.
 * Security boundary: Does NOT expose IPC callers or privileged external-browser actions
 * to webpage frames. External authentication handoff is rendered exclusively in the
 * trusted Muthu Browser toolbar UI and authorized via sender verification.
 *
 * Responsibilities:
 * - Content-level ad blocking, styling, and video player enhancements
 */

// ─── YouTube Ad-Shield & Instant Video Ad Skipper ─────────────
if (window.location.hostname.includes('youtube.com')) {
  // Inject CSS to hide all ad elements, banners, and overlays
  const YOUTUBE_AD_CSS = `
    .video-ads,
    .ytp-ad-module,
    .ytp-ad-player-overlay,
    .ytp-ad-player-overlay-layout,
    .ytp-ad-image-overlay,
    .ytp-ad-text-overlay,
    .ytp-ad-overlay-container,
    .ytp-ad-message-container,
    ytd-ad-slot-renderer,
    ytd-banner-promo-renderer,
    ytd-promoted-video-renderer,
    ytd-in-feed-ad-layout-renderer,
    ytd-statement-banner-renderer,
    ytd-display-ad-renderer,
    #player-ads,
    #masthead-ad,
    .ytd-merch-shelf-renderer,
    ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
    ytd-item-section-renderer:has(ytd-ad-slot-renderer),
    ytd-ad-slot-renderer,
    #panels ytd-ad-slot-renderer,
    ytd-engagement-panel-section-list-renderer[target-id="engagement-panel-ads"],
    tp-yt-paper-dialog:has(ytd-mealbar-promo-renderer),
    ytd-popup-container:has(ytd-mealbar-promo-renderer),
    ytd-enforcement-message-view-model {
      display: none !important;
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
      height: 0 !important;
      width: 0 !important;
    }
  `;

  const injectStyles = () => {
    try {
      const style = document.createElement('style');
      style.id = 'muthu-yt-adblock';
      style.textContent = YOUTUBE_AD_CSS;
      (document.head || document.documentElement).appendChild(style);
    } catch {}
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', injectStyles);
  } else {
    injectStyles();
  }

  // Active Ad Skipper Engine: Auto-skips video ads efficiently without burning CPU
  let isSkipScheduled = false;

  const scheduleSkipAds = () => {
    if (isSkipScheduled) return;
    isSkipScheduled = true;
    requestAnimationFrame(() => {
      isSkipScheduled = false;
      skipAds();
    });
  };

  const skipAds = () => {
    try {
      const moviePlayer = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
      const isAdActive = Boolean(moviePlayer && (
        moviePlayer.classList.contains('ad-showing') ||
        moviePlayer.classList.contains('ad-interrupting') ||
        document.querySelector('.ytp-ad-player-overlay') !== null ||
        document.querySelector('.ytp-ad-player-overlay-layout') !== null
      ));

      const video = (document.querySelector('video.html5-main-video') || document.querySelector('video')) as HTMLVideoElement | null;

      if (isAdActive && video) {
        // Fast-forward video ad to completion cleanly
        video.muted = true;
        video.playbackRate = 16.0;
        if (!isNaN(video.duration) && video.duration > 0) {
          video.currentTime = video.duration + 1;
        }
        // If ad is actively playing, schedule a follow-up verification check
        setTimeout(scheduleSkipAds, 300);
      }

      // Auto-click known skip buttons
      const skipButtons = [
        '.ytp-ad-skip-button',
        '.ytp-ad-skip-button-modern',
        '.ytp-skip-ad-button',
        '.ytp-ad-skip-button-container button',
        'button.ytp-ad-skip-button',
        '.ytp-ad-overlay-close-button',
        'tp-yt-paper-dialog #dismiss-button',
        'ytd-enforcement-message-view-model #dismiss-button'
      ];

      for (const selector of skipButtons) {
        const btn = document.querySelector(selector) as HTMLElement | null;
        if (btn) {
          btn.click();
        }
      }
    } catch {}
  };

  // Hook into YouTube SPA navigation and playback events (without continuous polling)
  window.addEventListener('yt-navigate-finish', () => {
    injectStyles();
    scheduleSkipAds();
  });
  window.addEventListener('yt-page-data-updated', scheduleSkipAds);
  window.addEventListener('load', scheduleSkipAds);
  document.addEventListener('play', scheduleSkipAds, true);

  // Hook into DOM mutations via debounced requestAnimationFrame to avoid CPU contention
  const observer = new MutationObserver(() => {
    scheduleSkipAds();
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      if (document.body) {
        observer.observe(document.body, { childList: true, subtree: true });
      }
    });
  }
}
