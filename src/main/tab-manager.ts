/**
 * Muthu Browser — Tab Manager
 *
 * Manages the lifecycle of browser tabs using Electron's WebContentsView API.
 * Each tab is a separate WebContentsView added to a BaseWindow's contentView.
 *
 * Responsibilities:
 * - Create / close / switch tabs
 * - Layout management (bounds recalculation on resize)
 * - Navigation (back, forward, reload, URL loading)
 * - Tab state broadcasting to the renderer via IPC
 * - Tab sleeping and discarding (delegates lifecycle to MemoryManager)
 * - Scroll position capture and restoration
 */

import { app, WebContentsView, session, Menu, shell, type BaseWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'path';
import fs from 'fs';
import type { TabRecord, TabInfo, TabStatus, FindMatchInfo } from './types';
import { getSpeedDialHtml } from './speeddial-html';
import { stripTrackingParams, isAuthOrPopup } from './url-utils';
import { googleOAuthService } from './google-oauth-service';
import { IPC } from '../shared/ipc-channels';

/** Height in pixels reserved for the toolbar UI at the top (Tab strip + Omnibox + BookmarksBar) */
const TOOLBAR_HEIGHT = 110;

/** Speed Dial Data URL */
const SPEED_DIAL_DATA_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(getSpeedDialHtml());

/** Default new-tab URL */
const NEW_TAB_URL = 'speeddial';

/** Chrome Desktop User-Agent */
const chromeVersion = process.versions.chrome || '130.0.6723.191';
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;

/**
 * Generate a unique tab ID using crypto.
 */
function generateTabId(): string {
  return randomUUID();
}

function isSpeedDialUrl(url: string): boolean {
  return url === SPEED_DIAL_DATA_URL;
}

/**
 * Safely check if a WebContentsView and its webContents are alive and not destroyed.
 */
function isWebContentsAlive(view?: WebContentsView | null): view is WebContentsView {
  try {
    return Boolean(view && view.webContents && !view.webContents.isDestroyed());
  } catch {
    return false;
  }
}

export class TabManager {
  private tabs = new Map<string, TabRecord>();
  private views = new Map<string, WebContentsView>();
  private activeTabId: string | null = null;
  private window: BaseWindow;

  /** Callback fired whenever tab state changes (tab list update → renderer) */
  public onTabsUpdated: ((tabs: TabInfo[]) => void) | null = null;

  /** Reference to the toolbar WebContentsView (for z-order management) */
  private toolbarView: WebContentsView | null = null;

  /** Closed tabs stack for reopening (Ctrl+Shift+T) */
  private closedTabs: Array<{ url: string; title: string; isPrivate: boolean }> = [];

  constructor(
    window: BaseWindow,
    private readonly configureSession?: (targetSession: Electron.Session) => void
  ) {
    this.window = window;

    // Recalculate bounds when window is resized
    this.window.on('resize', () => this.updateAllBounds());
  }

  /**
   * Register the toolbar view so it's always kept on top.
   */
  setToolbarView(view: WebContentsView): void {
    this.toolbarView = view;
  }

  // ─── Tab Creation ───────────────────────────────────────────────

  /**
   * Create a new tab and optionally navigate to a URL.
   * Returns the new tab's ID.
   */
  createTab(url?: string, isPrivate = false): string {
    const tabId = generateTabId();
    const targetUrl = url ?? NEW_TAB_URL;
    // A non-persistent partition gives every private tab the same isolated
    // session during this app run and deletes it when the final private tab closes.
    const partitionName = isPrivate ? 'muthu-incognito' : 'persist:muthu';

    // Create a new WebContentsView with sandboxed, isolated web preferences and tab preload
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'tab-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webgl: true,
        spellcheck: true,
        partition: partitionName,
      },
    });

    // Set Chrome User-Agent on session and webContents
    const tabSession = session.fromPartition(partitionName);
    tabSession.setUserAgent(CHROME_UA);
    this.configureSession?.(tabSession);
    view.webContents.setUserAgent(CHROME_UA);

    // Create the tab record
    const record: TabRecord = {
      id: tabId,
      url: targetUrl,
      title: isPrivate ? 'Private Tab' : 'New Tab',
      favicon: '',
      status: 'active',
      isLoading: true,
      isPrivate,
      lastActiveTime: Date.now(),
      scrollPosition: { x: 0, y: 0 },
      historyEntries: [],
      historyIndex: -1,
    };

    this.tabs.set(tabId, record);
    this.views.set(tabId, view);

    // Add to window and position below toolbar
    this.window.contentView.addChildView(view);
    this.updateViewBounds(view);

    // Wire up WebContents events
    this.attachWebContentsEvents(tabId, view);

    const actualUrl = (targetUrl === 'speeddial' || targetUrl === 'about:blank' || !targetUrl)
      ? SPEED_DIAL_DATA_URL
      : targetUrl;

    if (actualUrl === SPEED_DIAL_DATA_URL) {
      record.title = 'Speed Dial';
    }

    // Navigate to the URL
    void view.webContents.loadURL(actualUrl).catch((error: Error) => {
      this.handleNavigationFailure(tabId, actualUrl, error);
    });

    // Switch to the new tab
    this.switchTab(tabId);

    console.log(`[Tabs] Created tab ${tabId} → ${targetUrl}`);
    return tabId;
  }

  // ─── Tab Switching ──────────────────────────────────────────────

  /**
   * Switch the active tab. Shows the target tab and hides all others.
   */
  switchTab(tabId: string): void {
    const targetRecord = this.tabs.get(tabId);
    if (!targetRecord) return;

    // Mark previous active tab as background
    if (this.activeTabId && this.activeTabId !== tabId) {
      const prevRecord = this.tabs.get(this.activeTabId);
      if (prevRecord && prevRecord.status === 'active') {
        prevRecord.status = 'background';
        prevRecord.lastActiveTime = Date.now();

        // Capture scroll position before switching away
        this.captureScrollPosition(this.activeTabId);
      }
    }

    // If the target tab was discarded, it needs to be restored first
    if (targetRecord.status === 'discarded') {
      this.restoreTab(tabId);
      return; // restoreTab will call switchTab again after loading
    }

    // If the tab was sleeping, wake it up
    if (targetRecord.status === 'sleeping') {
      this.wakeTab(tabId);
    }

    // Mark target as active
    targetRecord.status = 'active';
    targetRecord.lastActiveTime = Date.now();
    this.activeTabId = tabId;

    // Update z-order: remove all tab views, add only the active one,
    // then ensure toolbar is on top
    for (const [id, view] of this.views.entries()) {
      if (id !== tabId) {
        try {
          this.window.contentView.removeChildView(view);
        } catch { /* View may already be removed */ }
      }
    }

    const activeView = this.views.get(tabId);
    if (activeView) {
      this.window.contentView.addChildView(activeView);
      this.updateViewBounds(activeView);
    }

    // Keep toolbar on top
    if (this.toolbarView) {
      this.window.contentView.addChildView(this.toolbarView);
    }

    this.broadcastTabsUpdate();
  }

  // ─── Tab Closing ────────────────────────────────────────────────

  /**
   * Close a tab and destroy its WebContents.
   */
  closeTab(tabId: string): void {
    const closingRecord = this.tabs.get(tabId);
    const view = this.views.get(tabId);

    // Remove view from window
    if (view) {
      try {
        this.window.contentView.removeChildView(view);
      } catch { /* already removed */ }

      // Destroy the WebContents to free memory
      if (isWebContentsAlive(view)) {
        try {
          view.webContents.close();
        } catch { /* already closed */ }
      }
    }

    // Save to closed tabs stack (NEVER save private tabs to prevent session data restoration)
    if (!closingRecord?.isPrivate && closingRecord?.url && closingRecord.url !== 'speeddial' && closingRecord.url !== SPEED_DIAL_DATA_URL) {
      this.closedTabs.push({
        url: closingRecord.url,
        title: closingRecord.title,
        isPrivate: false,
      });
      if (this.closedTabs.length > 30) {
        this.closedTabs.shift();
      }
    }

    this.views.delete(tabId);
    this.tabs.delete(tabId);

    // Clear the in-memory private profile as soon as its last tab is closed.
    if (closingRecord?.isPrivate && !Array.from(this.tabs.values()).some((tab) => tab.isPrivate)) {
      const incognitoSession = session.fromPartition('muthu-incognito');
      void incognitoSession.clearStorageData().catch(() => {});
      void incognitoSession.clearCache().catch(() => {});
      void incognitoSession.clearAuthCache().catch(() => {});
      void incognitoSession.clearHostResolverCache().catch(() => {});
    }

    // If we closed the active tab, switch to another
    if (this.activeTabId === tabId) {
      const remainingIds = Array.from(this.tabs.keys());
      if (remainingIds.length > 0) {
        this.switchTab(remainingIds[remainingIds.length - 1]);
      } else {
        // No tabs left — create a new one
        this.activeTabId = null;
        this.createTab();
      }
    }

    this.broadcastTabsUpdate();
    this.saveSession();
    console.log(`[Tabs] Closed tab ${tabId}`);
  }

  /**
   * Reopen the most recently closed tab (Ctrl+Shift+T).
   * Will never restore private tabs.
   */
  restoreClosedTab(): string | null {
    const item = this.closedTabs.pop();
    if (!item) return null;
    return this.createTab(item.url, false);
  }

  /**
   * Duplicate an existing tab, cloning navigation history and scroll state.
   */
  duplicateTab(tabId: string): string | null {
    const record = this.tabs.get(tabId);
    if (!record) return null;
    const newTabId = this.createTab(record.url, record.isPrivate);
    const newRecord = this.tabs.get(newTabId);
    if (newRecord) {
      newRecord.historyEntries = [...(record.historyEntries || [])];
      newRecord.historyIndex = record.historyIndex ?? 0;
      newRecord.scrollPosition = { ...(record.scrollPosition || { x: 0, y: 0 }) };
      newRecord.title = record.title;
    }
    return newTabId;
  }

  /**
   * Persist active session tabs to disk.
   */
  saveSession(): void {
    try {
      const sessionData = Array.from(this.tabs.values())
        .filter((t) => !t.isPrivate && t.url && t.url !== 'speeddial' && t.url !== SPEED_DIAL_DATA_URL)
        .map((t) => ({ url: t.url, title: t.title }));

      const sessionPath = path.join(app.getPath('userData'), 'muthu-last-session.json');
      fs.writeFileSync(sessionPath, JSON.stringify(sessionData, null, 2), 'utf8');
    } catch (err) {
      console.error('[Tabs] Failed to save session:', err);
    }
  }

  /**
   * Restore tabs from last saved session.
   */
  restoreSession(): boolean {
    try {
      const sessionPath = path.join(app.getPath('userData'), 'muthu-last-session.json');
      if (!fs.existsSync(sessionPath)) return false;
      const raw = fs.readFileSync(sessionPath, 'utf8');
      const list: Array<{ url: string; title: string }> = JSON.parse(raw);
      if (!Array.isArray(list) || list.length === 0) return false;

      for (const entry of list) {
        if (entry.url) {
          this.createTab(entry.url, false);
        }
      }
      return true;
    } catch (err) {
      console.error('[Tabs] Failed to restore session:', err);
      return false;
    }
  }

  // ─── Navigation ─────────────────────────────────────────────────

  /**
   * Navigate the specified tab to a URL.
   */
  navigateTo(tabId: string, url: string): void {
    const view = this.views.get(tabId);
    if (!isWebContentsAlive(view)) return;

    const actualUrl = (url === 'speeddial' || url === 'about:blank' || !url)
      ? SPEED_DIAL_DATA_URL
      : url;

    const record = this.tabs.get(tabId);
    if (record) {
      record.isLoading = true;
      record.url = (actualUrl === SPEED_DIAL_DATA_URL) ? 'speeddial' : actualUrl;
      if (actualUrl === SPEED_DIAL_DATA_URL) {
        record.title = 'Speed Dial';
      }
    }

    void view.webContents.loadURL(actualUrl).catch((error: Error) => {
      this.handleNavigationFailure(tabId, actualUrl, error);
    });
    view.webContents.focus();
    this.broadcastTabsUpdate();
  }

  /** Focus the active tab's webContents */
  focusActiveTab(): void {
    if (!this.activeTabId) return;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      view.webContents.focus();
    }
  }

  goBack(tabId: string): void {
    const view = this.views.get(tabId);
    if (isWebContentsAlive(view)) {
      try {
        if (view.webContents.navigationHistory.canGoBack()) {
          view.webContents.navigationHistory.goBack();
        }
      } catch { /* ignore */ }
      setTimeout(() => this.broadcastTabsUpdate(), 100);
    }
  }

  goForward(tabId: string): void {
    const view = this.views.get(tabId);
    if (isWebContentsAlive(view)) {
      try {
        if (view.webContents.navigationHistory.canGoForward()) {
          view.webContents.navigationHistory.goForward();
        }
      } catch { /* ignore */ }
      setTimeout(() => this.broadcastTabsUpdate(), 100);
    }
  }

  reload(tabId: string): void {
    const view = this.views.get(tabId);
    if (isWebContentsAlive(view)) {
      try {
        view.webContents.reload();
      } catch { /* ignore */ }
    }
  }

  stopLoading(tabId: string): void {
    const view = this.views.get(tabId);
    if (isWebContentsAlive(view)) {
      try {
        view.webContents.stop();
      } catch { /* ignore */ }
    }
  }

  // ─── Tab Sleeping / Waking ──────────────────────────────────────

  /**
   * Put a tab to sleep — throttle JS and mute audio.
   * The WebContents remains in memory but is heavily throttled.
   */
  sleepTab(tabId: string): void {
    const view = this.views.get(tabId);
    const record = this.tabs.get(tabId);
    if (!view || !record || record.status === 'discarded' || !isWebContentsAlive(view)) return;

    // Capture scroll position before sleep
    this.captureScrollPosition(tabId);

    // Enable aggressive background throttling
    try {
      view.webContents.setBackgroundThrottling(true);
      view.webContents.setAudioMuted(true);
    } catch { /* ignore */ }

    record.status = 'sleeping';
    this.broadcastTabsUpdate();
    console.log(`[Tabs] Tab ${tabId} is now sleeping`);
  }

  /**
   * Wake a sleeping tab — restore normal JS execution.
   */
  private wakeTab(tabId: string): void {
    const view = this.views.get(tabId);
    const record = this.tabs.get(tabId);
    if (!view || !record || !isWebContentsAlive(view)) return;

    try {
      view.webContents.setBackgroundThrottling(false);
      view.webContents.setAudioMuted(false);
    } catch { /* ignore */ }

    record.status = 'background';
    console.log(`[Tabs] Tab ${tabId} woke up`);
  }

  // ─── Tab Discarding / Restoring ─────────────────────────────────

  /**
   * Fully discard a tab — destroy WebContents and save metadata.
   * The tab remains in the tab bar as a placeholder.
   */
  discardTab(tabId: string): void {
    const view = this.views.get(tabId);
    const record = this.tabs.get(tabId);
    if (!view || !record || tabId === this.activeTabId) return;

    // Capture final state
    if (isWebContentsAlive(view)) {
      try {
        const currentUrl = view.webContents.getURL();
        record.url = isSpeedDialUrl(currentUrl) ? 'speeddial' : currentUrl || record.url;
        record.title = view.webContents.getTitle() || record.title;
        this.captureScrollPosition(tabId);
      } catch { /* ignore */ }
    }

    // Remove from window and destroy WebContents
    try {
      this.window.contentView.removeChildView(view);
    } catch { /* already removed */ }

    if (isWebContentsAlive(view)) {
      try {
        view.webContents.close();
      } catch { /* ignore */ }
    }

    this.views.delete(tabId);
    record.status = 'discarded';

    this.broadcastTabsUpdate();
    console.log(`[Tabs] Tab ${tabId} discarded (URL saved: ${record.url})`);
  }

  /**
   * Restore a discarded tab — create new WebContents and load saved URL.
   */
  restoreTab(tabId: string): void {
    const record = this.tabs.get(tabId);
    if (!record || record.status !== 'discarded') return;

    console.log(`[Tabs] Restoring tab ${tabId} → ${record.url}`);

    // Demote the currently active tab before restoring
    if (this.activeTabId && this.activeTabId !== tabId) {
      const prevRecord = this.tabs.get(this.activeTabId);
      if (prevRecord && prevRecord.status === 'active') {
        prevRecord.status = 'background';
        prevRecord.lastActiveTime = Date.now();
        this.captureScrollPosition(this.activeTabId);
      }
      // Remove previous active view from window
      const prevView = this.views.get(this.activeTabId);
      if (prevView) {
        try {
          this.window.contentView.removeChildView(prevView);
        } catch { /* already removed */ }
      }
    }

    const partitionName = record.isPrivate ? 'muthu-incognito' : 'persist:muthu';
    // Create fresh WebContentsView
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, 'tab-preload.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webgl: true,
        spellcheck: true,
        partition: partitionName,
      },
    });

    view.webContents.setUserAgent(CHROME_UA);
    this.configureSession?.(session.fromPartition(partitionName));

    this.views.set(tabId, view);

    // Add to window
    this.window.contentView.addChildView(view);
    this.updateViewBounds(view);

    // Wire up events
    this.attachWebContentsEvents(tabId, view);

    // Load the saved URL
    record.isLoading = true;
    record.status = 'active';
    const actualUrl = record.url === 'speeddial' ? SPEED_DIAL_DATA_URL : record.url;
    void view.webContents.loadURL(actualUrl).catch((error: Error) => {
      this.handleNavigationFailure(tabId, actualUrl, error);
    });

    // Restore scroll position after page loads
    view.webContents.once('did-finish-load', () => {
      if (record.scrollPosition.x !== 0 || record.scrollPosition.y !== 0) {
        view.webContents.executeJavaScript(
          `window.scrollTo(${record.scrollPosition.x}, ${record.scrollPosition.y});`
        ).catch(() => { /* ignore scroll restore failures */ });
      }
    });

    // Switch to the restored tab
    this.activeTabId = tabId;
    record.lastActiveTime = Date.now();

    // Ensure proper z-order
    if (this.toolbarView) {
      this.window.contentView.addChildView(this.toolbarView);
    }

    this.broadcastTabsUpdate();
  }

  // ─── Layout ─────────────────────────────────────────────────────

  private toolbarHeight: number = TOOLBAR_HEIGHT;

  /**
   * Adjust the active tab bounds when toolbar height changes (e.g. infobars).
   */
  public setToolbarHeight(height: number): void {
    if (this.toolbarHeight === height) return;
    this.toolbarHeight = height;
    if (this.activeTabId) {
      const activeView = this.views.get(this.activeTabId);
      if (isWebContentsAlive(activeView)) {
        this.updateViewBounds(activeView);
      }
    }
  }

  /**
   * Update the bounds of a single WebContentsView to fill below the toolbar.
   */
  private updateViewBounds(view: WebContentsView): void {
    const bounds = this.window.getContentBounds();
    view.setBounds({
      x: 0,
      y: this.toolbarHeight,
      width: bounds.width,
      height: Math.max(0, bounds.height - this.toolbarHeight),
    });
  }

  /**
   * Recalculate bounds for all visible views (called on window resize).
   */
  private updateAllBounds(): void {
    const bounds = this.window.getContentBounds();

    // Update toolbar view bounds
    if (this.toolbarView) {
      this.toolbarView.setBounds({
        x: 0,
        y: 0,
        width: bounds.width,
        height: this.toolbarHeight,
      });
    }

    // Update only the active tab view
    if (this.activeTabId) {
      const activeView = this.views.get(this.activeTabId);
      if (activeView) {
        this.updateViewBounds(activeView);
      }
    }
  }

  // ─── Internal Helpers ───────────────────────────────────────────

  /**
   * Attach navigation and title/favicon event listeners to a WebContentsView.
   */
  private attachWebContentsEvents(tabId: string, view: WebContentsView): void {
    const wc = view.webContents;

    // Track page title changes
    wc.on('page-title-updated', (_event, title) => {
      const record = this.tabs.get(tabId);
      if (record) {
        record.title = title;
        this.broadcastTabsUpdate();
      }
    });

    // Track URL changes (navigation)
    wc.on('did-navigate', (_event, url) => {
      const record = this.tabs.get(tabId);
      if (record) {
        const cleanUrl = isSpeedDialUrl(url) ? 'speeddial' : url;
        record.url = cleanUrl;
        if (cleanUrl !== 'speeddial') {
          if (!record.historyEntries) record.historyEntries = [];
          if (record.historyIndex < record.historyEntries.length - 1) {
            record.historyEntries = record.historyEntries.slice(0, record.historyIndex + 1);
          }
          record.historyEntries.push({ url: cleanUrl, title: record.title || cleanUrl });
          record.historyIndex = record.historyEntries.length - 1;
        }
        if (isSpeedDialUrl(url)) {
          record.title = 'Speed Dial';
        }
        record.isLoading = false;
        this.broadcastTabsUpdate();
      }
    });

    wc.on('did-navigate', (_event, url) => {
      if (url.includes('accounts.google.com/v3/signin/rejected') || (url.includes('accounts.google.com') && url.includes('ServiceLogin'))) {
        console.warn(`[Google Sign-In] Navigated to Google account authentication (${url}). Google restricts web sign-in inside embedded browser frameworks per RFC 8252.`);
      }
    });

    wc.on('did-navigate-in-page', (_event, url) => {
      const record = this.tabs.get(tabId);
      if (record) {
        record.url = isSpeedDialUrl(url) ? 'speeddial' : url;
        this.broadcastTabsUpdate();
      }
    });

    // Keep full Ghostery blocking enabled at the session level while still
    // removing known tracking parameters from user-triggered navigations.
    wc.on('will-navigate', (event, url) => {
      if (url.startsWith('muthu-action://open-default-browser')) {
        event.preventDefault();
        try {
          const parsed = new URL(url);
          const target = parsed.searchParams.get('url') || 'https://accounts.google.com';
          void googleOAuthService.openInSystemBrowser(target);
        } catch { /* ignore invalid action URLs */ }
        return;
      }

      const cleanedUrl = stripTrackingParams(url);
      if (cleanedUrl !== url) {
        event.preventDefault();
        void wc.loadURL(cleanedUrl).catch((error: Error) => {
          this.handleNavigationFailure(tabId, cleanedUrl, error);
        });
      }
    });

    // Ensure final redirected URL is reflected in tab state for trusted UI notices
    wc.on('did-finish-load', () => {
      const record = this.tabs.get(tabId);
      if (record) {
        const finalUrl = wc.getURL();
        if (finalUrl && finalUrl !== record.url && !isSpeedDialUrl(finalUrl)) {
          record.url = finalUrl;
          this.broadcastTabsUpdate();
        }
      }
    });

    // Track loading state
    wc.on('did-start-loading', () => {
      const record = this.tabs.get(tabId);
      if (record) {
        record.isLoading = true;
        this.broadcastTabsUpdate();
      }
    });

    wc.on('did-stop-loading', () => {
      const record = this.tabs.get(tabId);
      if (record) {
        record.isLoading = false;
        this.broadcastTabsUpdate();
      }
    });

    // Track favicon
    wc.on('page-favicon-updated', (_event, favicons) => {
      const record = this.tabs.get(tabId);
      if (record && favicons.length > 0) {
        record.favicon = favicons[0];
        this.broadcastTabsUpdate();
      }
    });

    // Handle Find in Page results
    wc.on('found-in-page', (_event, result) => {
      if (this.toolbarView && !this.toolbarView.webContents.isDestroyed()) {
        const matchInfo: FindMatchInfo = {
          activeMatchOrdinal: result.activeMatchOrdinal,
          matches: result.matches,
          finalUpdate: result.finalUpdate,
        };
        this.toolbarView.webContents.send(IPC.FIND_MATCH, matchInfo);
      }
    });

    // Right-click context menu (Chrome style)
    wc.on('context-menu', (_event, params) => {
      const template: Electron.MenuItemConstructorOptions[] = [];

      if (params.linkURL) {
        template.push(
          {
            label: 'Open Link in New Tab',
            click: () => this.createTab(params.linkURL),
          },
          {
            label: 'Open Link in Private Tab',
            click: () => this.createTab(params.linkURL, true),
          },
          {
            label: 'Copy Link Address',
            click: () => wc.copy(),
          },
          { type: 'separator' }
        );
      }

      if (params.isEditable) {
        template.push(
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
          { type: 'separator' }
        );
      } else if (params.selectionText) {
        template.push(
          { role: 'copy' },
          {
            label: `Search Google for "${params.selectionText.substring(0, 20)}..."`,
            click: () => this.createTab(`https://www.google.com/search?q=${encodeURIComponent(params.selectionText)}`),
          },
          { type: 'separator' }
        );
      }

      template.push(
        {
          label: 'Back',
          enabled: wc.navigationHistory.canGoBack(),
          click: () => wc.navigationHistory.goBack(),
        },
        {
          label: 'Forward',
          enabled: wc.navigationHistory.canGoForward(),
          click: () => wc.navigationHistory.goForward(),
        },
        {
          label: 'Reload',
          click: () => wc.reload(),
        },
        { type: 'separator' },
        {
          label: 'Inspect Element',
          click: () => wc.inspectElement(params.x, params.y),
        }
      );

      const menu = Menu.buildFromTemplate(template);
      menu.popup();
    });

    // ── Intercept ALL new window attempts ──────────────────────
    // Preserves window.opener and postMessage for OAuth / Auth popups,
    // and converts regular links into new tabs inside Muthu Browser.
    wc.setWindowOpenHandler(({ url, features }) => {
      if (!url) {
        return { action: 'deny' };
      }

      if (url.startsWith('muthu-action://open-default-browser')) {
        try {
          const parsed = new URL(url);
          const target = parsed.searchParams.get('url') || 'https://accounts.google.com';
          void googleOAuthService.openInSystemBrowser(target);
        } catch { /* ignore */ }
        return { action: 'deny' };
      }

      // Explicit scheme allowlist for popups: only https: and http:
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(url);
      } catch {
        return { action: 'deny' };
      }

      if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
        return { action: 'deny' };
      }

      const isPrivate = this.tabs.get(tabId)?.isPrivate ?? false;
      const popupPartition = isPrivate ? 'muthu-incognito' : 'persist:muthu';

      if (isAuthOrPopup(url, features)) {
        console.log(`[Tabs] Allowing OAuth / Auth popup window: ${url}`);
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 550,
            height: 680,
            minWidth: 380,
            minHeight: 450,
            autoHideMenuBar: true,
            backgroundColor: '#202124',
            webPreferences: {
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              preload: path.join(__dirname, 'tab-preload.js'),
              partition: popupPartition,
            },
          },
        };
      }

      console.log(`[Tabs] Intercepting new-window request → new tab: ${url}`);
      setImmediate(() => this.createTab(url, isPrivate));
      return { action: 'deny' };
    });
  }

  // ─── Find in Page ───────────────────────────────────────────────

  findInPage(text: string, options?: { forward?: boolean; findNext?: boolean }): void {
    if (!this.activeTabId) return;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        view.webContents.findInPage(text, options);
      } catch { /* ignore */ }
    }
  }

  findStop(action: 'clearSelection' | 'keepSelection' | 'activateSelection' = 'clearSelection'): void {
    if (!this.activeTabId) return;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        view.webContents.stopFindInPage(action);
      } catch { /* ignore */ }
    }
  }

  // ─── Zoom & DevTools Controls ──────────────────────────────────

  zoomIn(): number {
    if (!this.activeTabId) return 1;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        const current = view.webContents.getZoomFactor();
        const next = Math.min(current + 0.1, 3.0);
        view.webContents.setZoomFactor(next);
        return next;
      } catch { /* ignore */ }
    }
    return 1;
  }

  zoomOut(): number {
    if (!this.activeTabId) return 1;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        const current = view.webContents.getZoomFactor();
        const next = Math.max(current - 0.1, 0.3);
        view.webContents.setZoomFactor(next);
        return next;
      } catch { /* ignore */ }
    }
    return 1;
  }

  zoomReset(): number {
    if (!this.activeTabId) return 1;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        view.webContents.setZoomFactor(1.0);
      } catch { /* ignore */ }
    }
    return 1;
  }

  toggleDevTools(): void {
    if (!this.activeTabId) return;
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        if (view.webContents.isDevToolsOpened()) {
          view.webContents.closeDevTools();
        } else {
          view.webContents.openDevTools({ mode: 'detach' });
        }
      } catch { /* ignore */ }
    }
  }

  /**
   * Capture the current scroll position of a tab via JS execution.
   */
  private captureScrollPosition(tabId: string): void {
    const view = this.views.get(tabId);
    const record = this.tabs.get(tabId);
    if (!view || !record || !isWebContentsAlive(view)) return;

    view.webContents
      .executeJavaScript('[window.scrollX, window.scrollY]')
      .then(([x, y]: [number, number]) => {
        record.scrollPosition = { x, y };
      })
      .catch(() => { /* Page may not support JS execution */ });
  }

  private handleNavigationFailure(tabId: string, url: string, error: Error): void {
    const record = this.tabs.get(tabId);
    if (!record) return;

    record.isLoading = false;
    record.url = isSpeedDialUrl(url) ? 'speeddial' : url;
    this.broadcastTabsUpdate();
    console.warn(`[Tabs] Failed to load ${url}:`, error.message);
  }

  /**
   * Broadcast the current tab list to the renderer.
   */
  private broadcastTabsUpdate(): void {
    const tabInfoList = this.getTabList();
    this.onTabsUpdated?.(tabInfoList);
  }

  // ─── Public Accessors ───────────────────────────────────────────

  /**
   * Get the full tab list as renderer-safe TabInfo objects.
   */
  getTabList(): TabInfo[] {
    const result: TabInfo[] = [];
    for (const [, record] of this.tabs) {
      const view = this.views.get(record.id);
      const isAlive = isWebContentsAlive(view);
      let canGoBack = false;
      let canGoForward = false;
      if (isAlive && view?.webContents?.navigationHistory) {
        try {
          canGoBack = view.webContents.navigationHistory.canGoBack();
          canGoForward = view.webContents.navigationHistory.canGoForward();
        } catch { /* ignore */ }
      }
      result.push({
        id: record.id,
        url: record.url,
        title: record.title || 'New Tab',
        favicon: record.favicon,
        status: record.status,
        isLoading: record.isLoading,
        canGoBack,
        canGoForward,
        isPrivate: record.isPrivate ?? false,
      });
    }
    return result;
  }

  getActiveTabId(): string | null {
    return this.activeTabId;
  }

  getLastActiveTime(tabId: string): number {
    return this.tabs.get(tabId)?.lastActiveTime ?? Date.now();
  }

  getTabStatus(tabId: string): TabStatus | undefined {
    return this.tabs.get(tabId)?.status;
  }

  isTabPrivate(tabId: string): boolean {
    return Boolean(this.tabs.get(tabId)?.isPrivate);
  }

  getBackgroundTabIds(): string[] {
    return Array.from(this.tabs.keys()).filter((id) => id !== this.activeTabId);
  }

  getActiveTabUrl(): string {
    if (!this.activeTabId) return '';
    const view = this.views.get(this.activeTabId);
    if (isWebContentsAlive(view)) {
      try {
        return view.webContents.getURL();
      } catch { /* ignore */ }
    }
    return this.tabs.get(this.activeTabId)?.url ?? '';
  }
}


