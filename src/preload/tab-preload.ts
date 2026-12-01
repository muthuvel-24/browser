/**
 * Muthu Browser — Tab Content Preload Script
 *
 * Runs inside web page frames in an isolated context.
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
    } catch (e) {}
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

// ─── Google Sign-In Embedded Rejection Assistance (RFC 8252) ───
// Injects a Trusted-Types-safe assistive handoff banner when Google rejects embedded sign-in
if (window.location.hostname.includes('accounts.google.com')) {
  const showHandoffBanner = () => {
    try {
      if (document.getElementById('muthu-google-signin-helper')) return;

      const isRejected =
        window.location.pathname.includes('/rejected') ||
        window.location.href.includes('rejected') ||
        document.title.toLowerCase().includes("couldn't sign you in") ||
        (document.body && document.body.innerText && (
          document.body.innerText.includes("Couldn't sign you in") ||
          document.body.innerText.includes("may not be secure")
        ));

      if (!isRejected) return;

      // Construct using pure DOM methods to strictly adhere to W3C Trusted Types
      const banner = document.createElement('div');
      banner.id = 'muthu-google-signin-helper';
      banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#1a73e8;color:#ffffff;padding:12px 20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:13.5px;display:flex;align-items:center;justify-content:space-between;box-shadow:0 3px 12px rgba(0,0,0,0.35);';

      const textWrapper = document.createElement('div');
      textWrapper.style.cssText = 'display:flex;align-items:center;gap:10px;font-weight:500;';
      const text = document.createElement('span');
      text.textContent = 'Google Sign-In Protected: Google restricts web authentication inside embedded applications (RFC 8252).';
      textWrapper.appendChild(text);

      const btnWrapper = document.createElement('div');
      btnWrapper.style.cssText = 'display:flex;align-items:center;gap:10px;';

      const btn = document.createElement('a');
      btn.textContent = 'Open in Default Browser';
      btn.href = 'muthu-action://open-default-browser?url=' + encodeURIComponent(window.location.href);
      btn.style.cssText = 'background:#ffffff;color:#1a73e8;font-weight:600;padding:6px 14px;border-radius:4px;text-decoration:none;cursor:pointer;display:inline-block;box-shadow:0 1px 3px rgba(0,0,0,0.2);';

      const closeBtn = document.createElement('button');
      closeBtn.textContent = '×';
      closeBtn.style.cssText = 'background:transparent;border:none;color:#ffffff;font-size:20px;cursor:pointer;line-height:1;padding:0 6px;';
      closeBtn.onclick = () => banner.remove();

      btnWrapper.appendChild(btn);
      btnWrapper.appendChild(closeBtn);

      banner.appendChild(textWrapper);
      banner.appendChild(btnWrapper);

      const container = document.body || document.documentElement;
      if (container) {
        container.prepend(banner);
      }
    } catch { /* ignore DOM errors */ }
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', showHandoffBanner);
  } else {
    showHandoffBanner();
  }
  window.addEventListener('load', showHandoffBanner);

  // Observe DOM changes in case Google renders the rejection card dynamically
  const googleObserver = new MutationObserver(() => {
    showHandoffBanner();
  });
  if (document.body) {
    googleObserver.observe(document.body, { childList: true, subtree: true });
  } else {
    document.addEventListener('DOMContentLoaded', () => {
      if (document.body) googleObserver.observe(document.body, { childList: true, subtree: true });
    });
  }
}
