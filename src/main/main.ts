/**
 * Muthu Browser — Main Process Entry Point
 *
 * Bootstraps the Electron application:
 * 1. Applies Chromium flags
 * 2. Creates BaseWindow + toolbar WebContentsView (React UI)
 * 3. Initializes TabManager, MemoryManager, AdBlockEngine, ProxyManager
 * 4. Registers all IPC handlers
 * 5. Intercepts ALL new-window / external-URL events globally so every
 *    site opens inside Muthu Browser — never in an external browser.
 */

import { app, BaseWindow, WebContentsView, ipcMain, session, Menu, shell, dialog } from 'electron';
import type { Session } from 'electron';
import path from 'path';
import { TabManager } from './tab-manager';
import { MemoryManager } from './memory-manager';
import { AdBlockEngine } from './adblock-engine';
import { ProxyManager } from './proxy-manager';
import { SettingsStore } from './settings-store';
import { PermissionManager } from './permission-manager';
import { PrivacyEngine } from './privacy-engine';
import { VpnController } from './vpn-controller';
import { SearchClient } from './search-client';
import { AiClient } from './ai-client';
import { BenchmarkSuite } from './benchmark';
import { NetworkCoordinator } from './network-coordinator';
import { GoogleOAuthService } from './google-oauth-service';
import { isApprovedGoogleAuthUrl } from '../shared/auth-utils';
import { normalizeUrl, isAuthOrPopup } from './url-utils';
import { IPC } from '../shared/ipc-channels';
import type { VpnRegion, ProxyProtocol } from './types';
import type { BrowserSettings, ClearDataOptions } from './settings-types';
import {
  setupCertificateHandling,
  sanitizeFilename,
  isDangerousExtension,
  isSafeNavigation,
  isSafeExternalProtocol,
} from './security-manager';
import {
  isAuthorizedIpcSender,
  validateSettingValue,
  isValidSettingKey,
  clampToolbarHeight,
  validatePermissionParams,
} from './ipc-auth';

// ─── Chromium Flags ─────────────────────────────────────────────
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256');
app.commandLine.appendSwitch('gpu-rasterization-msaa-sample-count', '0');
app.commandLine.appendSwitch('renderer-process-limit', '8');
// Disable QUIC protocol (HTTP/3 over UDP) to prevent net::ERR_QUIC_PROTOCOL_ERROR on Gmail/Google services
app.commandLine.appendSwitch('disable-quic');
// Avoid exposing a local address over WebRTC when a proxy is in use.
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
// Encrypted DNS-over-HTTPS (DoH) — protects browsing queries from being logged by network servers or ISPs
app.commandLine.appendSwitch('enable-features', 'DnsOverHttps');
app.commandLine.appendSwitch('dns-over-https-mode', 'automatic');
app.commandLine.appendSwitch('dns-over-https-templates', 'https://cloudflare-dns.com/dns-query{?dns}');

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

let mainWindow: BaseWindow | null = null;
let toolbarView: WebContentsView | null = null;
let tabManager: TabManager;
let memoryManager: MemoryManager;
let adBlockEngine: AdBlockEngine;
let proxyManager: ProxyManager;
let settingsStore: SettingsStore;
let permissionManager: PermissionManager;
let privacyEngine: PrivacyEngine;
let networkCoordinator: NetworkCoordinator;
let vpnController: VpnController;
let searchClient: SearchClient;
let aiClient: AiClient;
let googleOAuthService: GoogleOAuthService;
const configuredTabSessions = new WeakSet<Session>();

// ─── Chrome-compatible User-Agent & Client Hints ────────────────
const chromeVersion = process.versions.chrome || '130.0.6723.191';
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;

// ─── Permission Hardening ───────────────────────────────────────

/** Allowed benign permissions by default */
const SAFE_PERMISSIONS = new Set(['fullscreen', 'clipboard-read', 'clipboard-sanitized-write']);

/**
 * Secure Permission Request Handler delegating to PermissionManager.
 */
function setupSecurePermissions(targetSession: Session): void {
  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (permissionManager) {
      permissionManager.handlePermissionRequest(webContents, permission, callback, details);
    } else {
      callback(SAFE_PERMISSIONS.has(permission));
    }
  });

  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    if (permissionManager) {
      return permissionManager.handlePermissionCheck(webContents, permission, requestingOrigin);
    }
    return SAFE_PERMISSIONS.has(permission);
  });
}

// ─── URL validation helper ──────────────────────────────────────
function shouldOpenInMuthu(url: string): boolean {
  if (!url) return false;
  if (url === 'about:blank') return false;
  if (url.startsWith('devtools://')) return false;
  if (url.startsWith('data:')) return false;
  if (url.startsWith('blob:')) return false;
  return isSafeNavigation(url);
}

// ─── Window Creation ────────────────────────────────────────────
async function createMainWindow(): Promise<void> {
  Menu.setApplicationMenu(null);

  // Initialize Settings Store
  settingsStore = new SettingsStore();

  mainWindow = new BaseWindow({
    width: 1400,
    height: 900,
    minWidth: 800,
    minHeight: 500,
    title: 'Muthu Browser',
    backgroundColor: '#0f0f1a',
  });

  // ─── Toolbar (React UI) ──────────────────────────────────────
  toolbarView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: false,  // needed for preload script IPC
      nodeIntegration: false,
      partition: 'muthu-toolbar',
    },
  });

  const contentBounds = mainWindow.getContentBounds();
  toolbarView.setBounds({ x: 0, y: 0, width: contentBounds.width, height: 110 });
  toolbarView.setBackgroundColor('#0f0f1a');
  mainWindow.contentView.addChildView(toolbarView);

  // Lock down navigation and window opening on toolbarView to prevent untrusted execution
  toolbarView.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  toolbarView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    await toolbarView.webContents.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    await toolbarView.webContents.loadFile(
      path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)
    );
  }

  // ─── Sessions setup ──────────────────────────────────────────
  const tabSession = session.fromPartition('persist:muthu');
  const incognitoSession = session.fromPartition('muthu-incognito');
  tabSession.setUserAgent(CHROME_UA);
  incognitoSession.setUserAgent(CHROME_UA);
  session.defaultSession.setUserAgent(CHROME_UA);

  // ─── Permission Manager ─────────────────────────────────────
  permissionManager = new PermissionManager();
  permissionManager.onPromptRequested = (prompt) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.PERMISSION_REQUEST, prompt);
    }
  };

  // ─── Privacy Engine & AdBlock Engine ────────────────────────
  privacyEngine = new PrivacyEngine();
  adBlockEngine = new AdBlockEngine();
  adBlockEngine.setEnabled(settingsStore.get('adBlockerEnabled'));
  adBlockEngine.setWhitelist(settingsStore.get('adBlockerWhitelist'));
  privacyEngine.setEnabled(settingsStore.get('adBlockerEnabled'));
  privacyEngine.setWhitelist(settingsStore.get('adBlockerWhitelist'));

  privacyEngine.onStatsChanged = (stats) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.PRIVACY_STATS_UPDATED, stats);
    }
  };

  adBlockEngine.onStatsUpdated = (stats) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.ADBLOCK_STATS_UPDATED, stats);
    }
  };

  // ─── Unified Network Coordinator (Single Authoritative webRequest Owner) ──
  networkCoordinator = new NetworkCoordinator(privacyEngine, adBlockEngine, settingsStore);
  if (toolbarView) {
    networkCoordinator.attachToSession(toolbarView.webContents.session, true);
  }

  // ─── VPN & Tunnel Controller ────────────────────────────────
  vpnController = new VpnController();
  vpnController.on('status-changed', () => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      if (proxyManager?.isEnabled()) {
        toolbarView.webContents.send(IPC.VPN_STATUS_CHANGED, proxyManager.getStatus());
      } else {
        toolbarView.webContents.send(IPC.VPN_STATUS_CHANGED, vpnController.getVpnStatus());
      }
    }
  });

  // ─── AI & Search Clients ────────────────────────────────────
  searchClient = new SearchClient();
  aiClient = new AiClient();

  // ─── Proxy Manager ───────────────────────────────────────────
  proxyManager = new ProxyManager();
  proxyManager.onStatusChanged = (status) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.VPN_STATUS_CHANGED, status);
    }
  };

  // Hook Settings changes
  settingsStore.onSettingsChanged = (settings) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.SETTINGS_CHANGED, settings);
    }
    adBlockEngine.setEnabled(settings.adBlockerEnabled);
    adBlockEngine.setWhitelist(settings.adBlockerWhitelist);
    privacyEngine.setEnabled(settings.adBlockerEnabled);
    privacyEngine.setWhitelist(settings.adBlockerWhitelist);
  };

  const configureTabSession = async (targetSession: Session): Promise<void> => {
    if (!configuredTabSessions.has(targetSession)) {
      configuredTabSessions.add(targetSession);
      targetSession.setUserAgent(CHROME_UA);
      setupSecurePermissions(targetSession);
      networkCoordinator.attachToSession(targetSession, false);
    }
    vpnController.registerSession(targetSession);
    await proxyManager.applyToSession(targetSession);
  };
  await configureTabSession(tabSession);
  await configureTabSession(incognitoSession);
  await configureTabSession(session.defaultSession);

  // ─── Tab Manager ─────────────────────────────────────────────
  tabManager = new TabManager(mainWindow, configureTabSession, {
    searchClient,
    getSearchEngine: () => settingsStore?.get('searchEngine') ?? 'muthu',
  });
  tabManager.setToolbarView(toolbarView);
  tabManager.onTabsUpdated = (tabs) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.TAB_UPDATED, tabs);
    }
  };
  tabManager.onSearchStateUpdated = (searchState) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.SEARCH_STATE_UPDATED, searchState);
    }
  };

  // ─── Memory Manager (Adaptive Process Metrics) ───────────────
  memoryManager = new MemoryManager({
    sleepThresholdMs: 25 * 60 * 1000,
    discardThresholdMs: 60 * 60 * 1000,
    getBackgroundTabIds: () => tabManager.getBackgroundTabIds(),
    getLastActiveTime: (tabId) => tabManager.getLastActiveTime(tabId),
    getTabStatus: (tabId) => tabManager.getTabStatus(tabId),
    sleepTab: (tabId) => tabManager.sleepTab(tabId),
    discardTab: (tabId) => tabManager.discardTab(tabId),
  });
  memoryManager.onStatsUpdated = (stats) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.MEMORY_STATS_UPDATED, stats);
    }
  };
  memoryManager.start();

  // ─── Initial Tabs ─────────────────────────────────────────────
  const startup = settingsStore.get('startupBehavior');
  if (startup === 'lastSession') {
    const restored = tabManager.restoreSession();
    if (!restored) tabManager.createTab('speeddial');
  } else if (startup === 'homepage') {
    const activeEngine = settingsStore.get('searchEngine') ?? 'muthu';
    tabManager.createTab(normalizeUrl(settingsStore.get('homepage') || 'speeddial', activeEngine));
  } else {
    tabManager.createTab('speeddial');
  }

  // Note: Resize/maximize/restore bounds recalculation is handled cohesively by TabManager.updateAllBounds()
  // so expanded overlays, docked banners, and active/background tabs stay synchronized without resetting to 110px.

  mainWindow.on('closed', () => {
    memoryManager.stop();
    mainWindow = null;
    toolbarView = null;
  });
}

// ─── Window Control IPC ─────────────────────────────────────────
function expectedProdToolbarPath(): string | undefined {
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) return undefined;
  return path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`);
}

function registerWindowControls(): void {
  function isFromToolbar(event: Electron.IpcMainEvent): boolean {
    return Boolean(
      toolbarView &&
      !toolbarView.webContents.isDestroyed() &&
      isAuthorizedIpcSender(
        event,
        toolbarView.webContents.id,
        MAIN_WINDOW_VITE_DEV_SERVER_URL,
        MAIN_WINDOW_VITE_NAME,
        expectedProdToolbarPath()
      )
    );
  }

  ipcMain.on('window:minimize', (event) => {
    if (isFromToolbar(event)) {
      mainWindow?.minimize();
    }
  });
  ipcMain.on('window:maximize', (event) => {
    if (isFromToolbar(event)) {
      if (mainWindow?.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow?.maximize();
      }
    }
  });
  ipcMain.on('window:close', (event) => {
    if (isFromToolbar(event)) {
      mainWindow?.close();
    }
  });
}


// ─── Downloads ──────────────────────────────────────────────────
import type { DownloadItemInfo } from './types';
const downloads: DownloadItemInfo[] = [];

function setupDownloadListener(): void {
  const tabSession = session.fromPartition('persist:muthu');
  tabSession.on('will-download', (_event, item) => {
    const rawFilename = item.getFilename();
    const safeFilename = sanitizeFilename(rawFilename);
    const isDangerous = isDangerousExtension(rawFilename);

    if (isDangerous && settingsStore?.get('warnDangerousDownloads')) {
      console.warn(`[Security] Dangerous download detected: ${safeFilename}`);
    }

    const defaultPath = settingsStore?.get('downloadPath');
    const askBefore = settingsStore?.get('askBeforeDownload');

    if (defaultPath && !askBefore) {
      try {
        item.setSavePath(path.join(defaultPath, safeFilename));
      } catch {
        // Fallback to default save path
      }
    }

    const downloadId = String(Date.now());
    const info: DownloadItemInfo = {
      id: downloadId,
      filename: safeFilename,
      savePath: item.getSavePath(),
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
      state: 'progressing',
      startTime: Date.now(),
    };
    downloads.unshift(info);
    broadcastDownloads();
    item.on('updated', (_e, state) => {
      info.receivedBytes = item.getReceivedBytes();
      info.savePath = item.getSavePath();
      info.state = state === 'interrupted' ? 'interrupted' : 'progressing';
      broadcastDownloads();
    });
    item.once('done', (_e, state) => {
      info.receivedBytes = item.getReceivedBytes();
      info.state = state === 'completed' ? 'completed' : 'cancelled';
      broadcastDownloads();
    });
  });
}

function broadcastDownloads(): void {
  if (toolbarView && !toolbarView.webContents.isDestroyed()) {
    toolbarView.webContents.send(IPC.DOWNLOAD_UPDATED, downloads);
  }
}

async function handleClearBrowsingData(options: ClearDataOptions): Promise<void> {
  const tabSession = session.fromPartition('persist:muthu');
  const storagesToClear: ('cookies' | 'localstorage' | 'indexdb' | 'serviceworkers' | 'cachestorage')[] = [];
  if (options.cookies) storagesToClear.push('cookies');
  if (options.localStorage) storagesToClear.push('localstorage');
  if (options.indexedDB) storagesToClear.push('indexdb');
  if (options.serviceWorkers) storagesToClear.push('serviceworkers');
  if (options.cache) storagesToClear.push('cachestorage');

  if (storagesToClear.length > 0) {
    await tabSession.clearStorageData({ storages: storagesToClear });
  }
  if (options.cache) {
    await tabSession.clearCache();
    await tabSession.clearHostResolverCache();
    await tabSession.clearAuthCache();
  }
}

// ─── IPC Handlers ───────────────────────────────────────────────
function registerIpcHandlers(): void {
  function assertAuthorizedSender(event: Electron.IpcMainInvokeEvent, channel: string): void {
    if (!toolbarView || toolbarView.webContents.isDestroyed()) {
      throw new Error(`[IPC Security] Toolbar view unavailable for ${channel}`);
    }
    if (
      !isAuthorizedIpcSender(
        event,
        toolbarView.webContents.id,
        MAIN_WINDOW_VITE_DEV_SERVER_URL,
        MAIN_WINDOW_VITE_NAME,
        expectedProdToolbarPath()
      )
    ) {
      console.warn(
        `[IPC Security] Denied unauthorized call to ${channel} from webContents ${event.sender?.id} frame ${event.senderFrame?.url}`
      );
      throw new Error(`[IPC Security] Unauthorized caller for ${channel}`);
    }
  }

  ipcMain.handle(IPC.TAB_CREATE, (event, url?: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_CREATE);
    if (!tabManager) return '';
    const activeEngine = settingsStore?.get('searchEngine') ?? 'muthu';
    const safeUrl = typeof url === 'string' && url.length <= 2048 ? normalizeUrl(url, activeEngine) : undefined;
    return tabManager.createTab(safeUrl, false);
  });

  ipcMain.handle(IPC.TAB_CREATE_PRIVATE, (event, url?: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_CREATE_PRIVATE);
    if (!tabManager) return '';
    const activeEngine = settingsStore?.get('searchEngine') ?? 'muthu';
    const safeUrl = typeof url === 'string' && url.length <= 2048 ? normalizeUrl(url, activeEngine) : undefined;
    return tabManager.createTab(safeUrl, true);
  });

  ipcMain.handle(IPC.TAB_CLOSE, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_CLOSE);
    if (typeof tabId === 'string' && tabId.length <= 128) {
      tabManager?.closeTab(tabId);
    }
  });

  ipcMain.handle(IPC.TAB_SWITCH, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_SWITCH);
    if (typeof tabId === 'string' && tabId.length <= 128) {
      tabManager?.switchTab(tabId);
    }
  });

  ipcMain.handle(IPC.TAB_NAVIGATE, (event, tabId: unknown, url: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_NAVIGATE);
    if (!tabManager || typeof url !== 'string' || url.length > 2048) return;
    const cleanId = typeof tabId === 'string' && tabId.length <= 128 ? tabId : '';
    const targetId = cleanId || tabManager.getActiveTabId() || tabManager.getTabList()[0]?.id || '';
    const activeEngine = settingsStore?.get('searchEngine') ?? 'muthu';
    if (targetId) tabManager.navigateTo(targetId, normalizeUrl(url, activeEngine));
  });

  ipcMain.handle(IPC.TAB_GO_BACK, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_GO_BACK);
    if (!tabManager) return;
    const cleanId = typeof tabId === 'string' && tabId.length <= 128 ? tabId : '';
    const targetId = cleanId || tabManager.getActiveTabId() || tabManager.getTabList()[0]?.id || '';
    if (targetId) tabManager.goBack(targetId);
  });

  ipcMain.handle(IPC.TAB_GO_FORWARD, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_GO_FORWARD);
    if (!tabManager) return;
    const cleanId = typeof tabId === 'string' && tabId.length <= 128 ? tabId : '';
    const targetId = cleanId || tabManager.getActiveTabId() || tabManager.getTabList()[0]?.id || '';
    if (targetId) tabManager.goForward(targetId);
  });

  ipcMain.handle(IPC.TAB_RELOAD, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_RELOAD);
    if (!tabManager) return;
    const cleanId = typeof tabId === 'string' && tabId.length <= 128 ? tabId : '';
    const targetId = cleanId || tabManager.getActiveTabId() || tabManager.getTabList()[0]?.id || '';
    if (targetId) tabManager.reload(targetId);
  });

  ipcMain.handle(IPC.TAB_STOP, (event, tabId: unknown) => {
    assertAuthorizedSender(event, IPC.TAB_STOP);
    if (!tabManager) return;
    const cleanId = typeof tabId === 'string' && tabId.length <= 128 ? tabId : '';
    const targetId = cleanId || tabManager.getActiveTabId() || tabManager.getTabList()[0]?.id || '';
    if (targetId) tabManager.stopLoading(targetId);
  });

  ipcMain.handle(IPC.TAB_LIST, (event) => {
    assertAuthorizedSender(event, IPC.TAB_LIST);
    return tabManager?.getTabList() ?? [];
  });

  ipcMain.handle(IPC.TOOLBAR_FOCUS, (event) => {
    assertAuthorizedSender(event, IPC.TOOLBAR_FOCUS);
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.focus();
    }
  });

  ipcMain.handle(IPC.TOOLBAR_RESIZE, (event, height: unknown) => {
    assertAuthorizedSender(event, IPC.TOOLBAR_RESIZE);
    if (tabManager) {
      tabManager.setToolbarHeight(typeof height === 'number' ? height : 110);
      return tabManager.getLayoutState();
    }
    if (toolbarView && mainWindow) {
      const bounds = mainWindow.getContentBounds();
      const numHeight = clampToolbarHeight(height, bounds.height);
      toolbarView.setBounds({ x: 0, y: 0, width: bounds.width, height: numHeight });
    }
    return null;
  });

  ipcMain.handle(IPC.LAYOUT_UPDATE, (event, layoutRequest: unknown) => {
    assertAuthorizedSender(event, IPC.LAYOUT_UPDATE);
    if (!tabManager) return null;
    if (!layoutRequest || typeof layoutRequest !== 'object') {
      return tabManager.getLayoutState();
    }
    const req = layoutRequest as Record<string, unknown>;
    return tabManager.setLayout({
      toolbarVisualHeight: typeof req.toolbarVisualHeight === 'number' ? req.toolbarVisualHeight : undefined,
      contentTopOffset: typeof req.contentTopOffset === 'number' ? req.contentTopOffset : undefined,
      coversContentViewport: typeof req.coversContentViewport === 'boolean' ? req.coversContentViewport : undefined,
    });
  });


  ipcMain.handle(IPC.CONTENT_FOCUS, (event) => {
    assertAuthorizedSender(event, IPC.CONTENT_FOCUS);
    tabManager?.focusActiveTab();
  });

  ipcMain.handle(IPC.FIND_IN_PAGE, (event, text: unknown, options?: { forward?: boolean; findNext?: boolean }) => {
    assertAuthorizedSender(event, IPC.FIND_IN_PAGE);
    if (typeof text === 'string' && text.length <= 500) {
      tabManager?.findInPage(text, options);
    }
  });

  ipcMain.handle(IPC.FIND_STOP, (event, action?: 'clearSelection' | 'keepSelection' | 'activateSelection') => {
    assertAuthorizedSender(event, IPC.FIND_STOP);
    tabManager?.findStop(action);
  });

  ipcMain.handle(IPC.ZOOM_IN, (event) => {
    assertAuthorizedSender(event, IPC.ZOOM_IN);
    return tabManager?.zoomIn() ?? 1;
  });


  ipcMain.handle(IPC.ZOOM_OUT, (event) => {
    assertAuthorizedSender(event, IPC.ZOOM_OUT);
    return tabManager?.zoomOut() ?? 1;
  });
  ipcMain.handle(IPC.ZOOM_RESET, (event) => {
    assertAuthorizedSender(event, IPC.ZOOM_RESET);
    return tabManager?.zoomReset() ?? 1;
  });

  ipcMain.handle(IPC.DEVTOOLS_TOGGLE, (event) => {
    assertAuthorizedSender(event, IPC.DEVTOOLS_TOGGLE);
    return tabManager?.toggleDevTools();
  });

  ipcMain.handle(IPC.DOWNLOAD_GET_LIST, (event) => {
    assertAuthorizedSender(event, IPC.DOWNLOAD_GET_LIST);
    return downloads;
  });

  ipcMain.handle(IPC.VPN_SELECT_PROFILE, async (event) => {
    assertAuthorizedSender(event, IPC.VPN_SELECT_PROFILE);
    if (!mainWindow) {
      return { canceled: true, error: 'Main browser window is unavailable.' };
    }
    const picker = await dialog.showOpenDialog(mainWindow, {
      title: 'Select WireGuard Configuration (.conf)',
      properties: ['openFile'],
      filters: [{ name: 'WireGuard Configuration', extensions: ['conf'] }],
    });
    if (picker.canceled || picker.filePaths.length === 0) {
      return { canceled: true, ...vpnController.listProfiles() };
    }
    try {
      const imported = vpnController.importProfile(picker.filePaths[0]);
      return { canceled: false, ...imported, status: vpnController.getVpnStatus() };
    } catch (err) {
      return {
        canceled: false,
        error: err instanceof Error ? err.message : 'Failed to validate WireGuard profile.',
        ...vpnController.listProfiles(),
      };
    }
  });

  ipcMain.handle(IPC.VPN_LIST_PROFILES, (event) => {
    assertAuthorizedSender(event, IPC.VPN_LIST_PROFILES);
    return vpnController.listProfiles();
  });

  ipcMain.handle(IPC.VPN_SET_ACTIVE_PROFILE, (event, profileId: unknown) => {
    assertAuthorizedSender(event, IPC.VPN_SET_ACTIVE_PROFILE);
    if (typeof profileId !== 'string' || !profileId.trim() || profileId.length > 128) {
      return { ok: false, error: 'Invalid profile ID.', ...vpnController.listProfiles(), status: vpnController.getVpnStatus() };
    }
    try {
      const updated = vpnController.setActiveProfile(profileId.trim());
      return { ok: true, ...updated, status: vpnController.getVpnStatus() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to select WireGuard profile.',
        ...vpnController.listProfiles(),
        status: vpnController.getVpnStatus(),
      };
    }
  });

  ipcMain.handle(IPC.VPN_REMOVE_PROFILE, async (event, profileId: unknown) => {
    assertAuthorizedSender(event, IPC.VPN_REMOVE_PROFILE);
    if (typeof profileId !== 'string' || !profileId.trim() || profileId.length > 128) {
      return { ok: false, error: 'Invalid profile ID.', ...vpnController.listProfiles(), status: vpnController.getVpnStatus() };
    }
    try {
      const updated = await vpnController.removeProfile(profileId.trim());
      return { ok: true, ...updated, status: vpnController.getVpnStatus() };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to remove WireGuard profile.',
        ...vpnController.listProfiles(),
        status: vpnController.getVpnStatus(),
      };
    }
  });

  ipcMain.handle(IPC.VPN_ENABLE, async (event, arg?: unknown) => {
    assertAuthorizedSender(event, IPC.VPN_ENABLE);
    const validRegions = new Set<VpnRegion>(['US', 'EU', 'Asia']);
    let safeRegion: VpnRegion = 'US';
    let profileId: string | undefined;

    if (typeof arg === 'string' && validRegions.has(arg as VpnRegion)) {
      safeRegion = arg as VpnRegion;
    } else if (arg && typeof arg === 'object') {
      const obj = arg as Record<string, unknown>;
      if (typeof obj.region === 'string' && validRegions.has(obj.region as VpnRegion)) {
        safeRegion = obj.region as VpnRegion;
      }
      if (typeof obj.profileId === 'string' && obj.profileId.trim() && obj.profileId.length <= 128) {
        profileId = obj.profileId.trim();
      }
    }

    if (proxyManager?.isEnabled()) {
      await proxyManager.disable();
    }
    const locMap: Record<VpnRegion, string> = { US: 'us-east', EU: 'eu-central', Asia: 'asia-sg' };
    await vpnController.connectVpn(locMap[safeRegion], profileId ? { profileId } : undefined);
    return vpnController.getVpnStatus(safeRegion);
  });

  ipcMain.handle(IPC.VPN_DISABLE, async (event) => {
    assertAuthorizedSender(event, IPC.VPN_DISABLE);
    if (proxyManager?.isEnabled()) {
      await proxyManager.disable();
    }
    await vpnController.setDirect();
    return vpnController.getVpnStatus('US');
  });

  ipcMain.handle(IPC.PROXY_ENABLE, async (event, config?: unknown) => {
    assertAuthorizedSender(event, IPC.PROXY_ENABLE);
    if (!config || typeof config !== 'object') {
      return proxyManager.enable('US');
    }
    const raw = config as Record<string, unknown>;
    const validRegions = new Set<VpnRegion>(['US', 'EU', 'Asia']);
    const safeRegion = typeof raw.region === 'string' && validRegions.has(raw.region as VpnRegion)
      ? (raw.region as VpnRegion)
      : 'US';
    if (typeof raw.host === 'string' && raw.host.trim()) {
      const protocol = (raw.protocol === 'http' || raw.protocol === 'https' || raw.protocol === 'socks5')
        ? (raw.protocol as ProxyProtocol)
        : 'socks5';
      const port = Number(raw.port);
      return proxyManager.enableCustomProxy({
        protocol,
        host: raw.host.trim(),
        port,
        region: safeRegion,
      });
    }
    return proxyManager.enable(safeRegion);
  });

  ipcMain.handle(IPC.PROXY_DISABLE, async (event) => {
    assertAuthorizedSender(event, IPC.PROXY_DISABLE);
    return proxyManager.disable();
  });

  ipcMain.handle(IPC.VPN_GET_STATUS, (event) => {
    assertAuthorizedSender(event, IPC.VPN_GET_STATUS);
    if (proxyManager?.isEnabled()) {
      return proxyManager.getStatus();
    }
    return vpnController.getVpnStatus();
  });

  ipcMain.handle(IPC.VPN_CHECK_IP, async (event) => {
    assertAuthorizedSender(event, IPC.VPN_CHECK_IP);
    return proxyManager.checkIp();
  });

  ipcMain.handle(IPC.ADBLOCK_GET_STATS, (event) => {
    assertAuthorizedSender(event, IPC.ADBLOCK_GET_STATS);
    return adBlockEngine?.getStats() ?? { totalBlocked: 0, sessionBlocked: 0, perTab: {} };
  });

  ipcMain.handle(IPC.MEMORY_GET_STATS, (event) => {
    assertAuthorizedSender(event, IPC.MEMORY_GET_STATS);
    return memoryManager?.getStats() ?? {
      sleepingTabs: 0,
      discardedTabs: 0,
      activeTabs: 1,
      totalTabs: 1,
      browserProcessMB: 0,
      processMemoryMB: 0,
      renderersMemoryMB: 0,
      totalSuiteMemoryMB: 0,
      systemTotalMB: 0,
      systemFreeMB: 0,
      estimatedSavedMB: 0,
      cpuPercent: 0,
      pressureLevel: 'normal',
    };
  });

  ipcMain.handle(IPC.MEMORY_RESTORE_TAB, (event, tabId: string) => {
    assertAuthorizedSender(event, IPC.MEMORY_RESTORE_TAB);
    if (typeof tabId === 'string' && tabId.length <= 128) {
      tabManager?.restoreTab(tabId);
    }
  });

  // ─── Settings IPC ───────────────────────────────────────────
  ipcMain.handle(IPC.SETTINGS_GET, (event, key: unknown) => {
    assertAuthorizedSender(event, IPC.SETTINGS_GET);
    if (isValidSettingKey(key)) {
      return settingsStore?.get(key);
    }
    return undefined;
  });

  ipcMain.handle(IPC.SETTINGS_SET, (event, key: unknown, value: unknown) => {
    assertAuthorizedSender(event, IPC.SETTINGS_SET);
    if (isValidSettingKey(key) && validateSettingValue(key, value)) {
      settingsStore?.set(key, value);
    } else {
      console.warn(`[Settings Security] Invalid setting key or value rejected for key: ${String(key)}`);
    }
  });

  ipcMain.handle(IPC.SETTINGS_GET_ALL, (event) => {
    assertAuthorizedSender(event, IPC.SETTINGS_GET_ALL);
    return settingsStore?.getAll() ?? {};
  });

  ipcMain.handle(IPC.SETTINGS_SET_ALL, (event, partial: unknown) => {
    assertAuthorizedSender(event, IPC.SETTINGS_SET_ALL);
    if (partial && typeof partial === 'object' && !Array.isArray(partial)) {
      const safePartial: Partial<BrowserSettings> = {};
      for (const [k, v] of Object.entries(partial)) {
        if (isValidSettingKey(k) && validateSettingValue(k, v)) {
          (safePartial as Record<string, unknown>)[k] = v;
        }
      }
      if (Object.keys(safePartial).length > 0) {
        settingsStore?.setAll(safePartial);
      }
    }
  });

  ipcMain.handle(IPC.SETTINGS_RESET, (event) => {
    assertAuthorizedSender(event, IPC.SETTINGS_RESET);
    settingsStore?.reset();
  });

  ipcMain.handle(IPC.CLEAR_BROWSING_DATA, async (event, options: ClearDataOptions) => {
    assertAuthorizedSender(event, IPC.CLEAR_BROWSING_DATA);
    await handleClearBrowsingData(options);
  });

  // ─── Tab Operations ─────────────────────────────────────────
  ipcMain.handle(IPC.TAB_DUPLICATE, (event, tabId: string) => {
    assertAuthorizedSender(event, IPC.TAB_DUPLICATE);
    if (typeof tabId === 'string' && tabId.length <= 128) {
      return tabManager?.duplicateTab(tabId);
    }
    return null;
  });

  ipcMain.handle(IPC.TAB_RESTORE_CLOSED, (event) => {
    assertAuthorizedSender(event, IPC.TAB_RESTORE_CLOSED);
    return tabManager?.restoreClosedTab();
  });

  // ─── Permission Manager IPC ─────────────────────────────────
  ipcMain.handle(IPC.PERMISSION_RESPONSE, (event, promptId: string, decision: 'allow' | 'block', remember: boolean) => {
    assertAuthorizedSender(event, IPC.PERMISSION_RESPONSE);
    if (typeof promptId === 'string' && (decision === 'allow' || decision === 'block')) {
      return permissionManager?.resolvePrompt(promptId, decision, Boolean(remember)) ?? false;
    }
    return false;
  });

  ipcMain.handle(IPC.PERMISSION_GET_ALL, (event) => {
    assertAuthorizedSender(event, IPC.PERMISSION_GET_ALL);
    return permissionManager?.getAllPermissions() ?? {};
  });

  ipcMain.handle(IPC.PERMISSION_SET, (event, origin: unknown, perm: unknown, decision: unknown) => {
    assertAuthorizedSender(event, IPC.PERMISSION_SET);
    const validated = validatePermissionParams(origin, perm, decision);
    if (validated.valid) {
      permissionManager?.setSitePermission(validated.origin, validated.perm as any, validated.decision);
    } else {
      console.warn(`[Permissions Security] Invalid permission update rejected for origin: ${String(origin)}`);
    }
  });

  ipcMain.handle(IPC.PERMISSION_RESET, (event, origin: string) => {
    assertAuthorizedSender(event, IPC.PERMISSION_RESET);
    if (typeof origin === 'string' && origin.length <= 512) {
      permissionManager?.resetSitePermissions(origin);
    }
  });

  // ─── Privacy Engine IPC ─────────────────────────────────────
  ipcMain.handle(IPC.PRIVACY_GET_SITE_STATS, (event, domain: string) => {
    assertAuthorizedSender(event, IPC.PRIVACY_GET_SITE_STATS);
    if (typeof domain === 'string' && domain.length <= 256) {
      return privacyEngine?.getSiteStats(domain) ?? { domain, adsBlocked: 0, trackersBlocked: 0, thirdPartyBlocked: 0, cookiesBlocked: 0, shieldEnabled: true };
    }
    return { domain: '', adsBlocked: 0, trackersBlocked: 0, thirdPartyBlocked: 0, cookiesBlocked: 0, shieldEnabled: true };
  });

  ipcMain.handle(IPC.PRIVACY_TOGGLE_SHIELD, (event, domain: string, enabled: boolean) => {
    assertAuthorizedSender(event, IPC.PRIVACY_TOGGLE_SHIELD);
    if (typeof domain === 'string' && domain.length <= 256) {
      privacyEngine?.toggleSiteShield(domain, Boolean(enabled));
    }
  });

  // ─── AI Search & Assistant IPC ──────────────────────────────
  ipcMain.handle(IPC.AI_SEARCH, async (event, query: string) => {
    assertAuthorizedSender(event, IPC.AI_SEARCH);
    if (typeof query === 'string' && query.length <= 2048) {
      return searchClient?.search(query);
    }
    return null;
  });

  ipcMain.handle(IPC.SEARCH_EXECUTE, async (event, payload: unknown) => {
    assertAuthorizedSender(event, IPC.SEARCH_EXECUTE);
    let query = '';
    let tabId = '';
    if (typeof payload === 'string') {
      query = payload;
    } else if (payload && typeof payload === 'object') {
      const obj = payload as Record<string, unknown>;
      if (typeof obj.query === 'string') query = obj.query;
      if (typeof obj.tabId === 'string') tabId = obj.tabId;
    }
    if (query.length > 2048 || tabId.length > 128) return null;

    if (tabManager && tabId) {
      return tabManager.executeSearchForTab(tabId, query);
    }
    return searchClient?.search(query) ?? null;
  });

  ipcMain.handle(IPC.AI_SUMMARIZE_PAGE, async (event, title: string, url: string, content: string) => {
    assertAuthorizedSender(event, IPC.AI_SUMMARIZE_PAGE);
    const activeTab = tabManager?.getActiveTabId();
    const isPrivate = activeTab ? tabManager.isTabPrivate(activeTab) : false;
    const res = await aiClient?.summarizePage(String(title || ''), String(url || ''), String(content || ''), {
      isPrivateTab: isPrivate,
    });
    return res?.answer || '';
  });

  ipcMain.handle(IPC.AI_EXPLAIN_TEXT, async (event, text: string, context?: string) => {
    assertAuthorizedSender(event, IPC.AI_EXPLAIN_TEXT);
    const activeTab = tabManager?.getActiveTabId();
    const isPrivate = activeTab ? tabManager.isTabPrivate(activeTab) : false;
    const res = await aiClient?.explainText(String(text || ''), context ? String(context) : undefined, {
      isPrivateTab: isPrivate,
    });
    return res?.answer || '';
  });

  ipcMain.handle(IPC.AI_ASK_QUESTION, async (event, question: string, content: string) => {
    assertAuthorizedSender(event, IPC.AI_ASK_QUESTION);
    const activeTab = tabManager?.getActiveTabId();
    const isPrivate = activeTab ? tabManager.isTabPrivate(activeTab) : false;
    const res = await aiClient?.askPageQuestion(String(question || ''), String(content || ''), {
      isPrivateTab: isPrivate,
    });
    return res?.answer || '';
  });

  ipcMain.handle(IPC.AI_EXTRACT_POINTS, async (event, content: string) => {
    assertAuthorizedSender(event, IPC.AI_EXTRACT_POINTS);
    const activeTab = tabManager?.getActiveTabId();
    const isPrivate = activeTab ? tabManager.isTabPrivate(activeTab) : false;
    const res = await aiClient?.extractKeyPoints(String(content || ''), {
      isPrivateTab: isPrivate,
    });
    return res?.answer || '';
  });


  // ─── Performance Diagnostics & Benchmark ────────────────────
  ipcMain.handle(IPC.BENCHMARK_RUN, async (event) => {
    assertAuthorizedSender(event, IPC.BENCHMARK_RUN);
    return BenchmarkSuite.runBenchmark();
  });

  // ─── Authentication & Identity (RFC 8252 & RFC 7636 PKCE) ─────
  ipcMain.handle(IPC.AUTH_GOOGLE_SIGNIN, async (event, options?: unknown) => {
    assertAuthorizedSender(event, IPC.AUTH_GOOGLE_SIGNIN);
    if (!googleOAuthService) {
      googleOAuthService = new GoogleOAuthService();
    }
    const rawOpts = typeof options === 'object' && options !== null ? (options as Record<string, unknown>) : {};
    const safeOpts = {
      clientId: typeof rawOpts.clientId === 'string' && rawOpts.clientId.length <= 256 ? rawOpts.clientId : undefined,
      scopes: Array.isArray(rawOpts.scopes)
        ? rawOpts.scopes.filter((s): s is string => typeof s === 'string' && s.length <= 128).slice(0, 10)
        : undefined,
    };
    return googleOAuthService.startAuthFlow(safeOpts);
  });

  ipcMain.handle(IPC.AUTH_GET_STATUS, (event) => {
    assertAuthorizedSender(event, IPC.AUTH_GET_STATUS);
    if (!googleOAuthService) {
      googleOAuthService = new GoogleOAuthService();
    }
    return googleOAuthService.getAuthStatus();
  });

  ipcMain.handle(IPC.AUTH_REFRESH_TOKEN, async (event) => {
    assertAuthorizedSender(event, IPC.AUTH_REFRESH_TOKEN);
    if (!googleOAuthService) {
      googleOAuthService = new GoogleOAuthService();
    }
    return googleOAuthService.refreshAccessToken();
  });

  ipcMain.handle(IPC.AUTH_SIGN_OUT, (event) => {
    assertAuthorizedSender(event, IPC.AUTH_SIGN_OUT);
    if (!googleOAuthService) {
      googleOAuthService = new GoogleOAuthService();
    }
    return googleOAuthService.signOut();
  });

  ipcMain.handle(IPC.AUTH_OPEN_EXTERNAL, async (event, url: unknown) => {
    assertAuthorizedSender(event, IPC.AUTH_OPEN_EXTERNAL);
    if (typeof url !== 'string' || !isApprovedGoogleAuthUrl(url)) {
      console.warn('[IPC Security] Rejected unapproved URL for external browser handoff.');
      return false;
    }
    if (!googleOAuthService) {
      googleOAuthService = new GoogleOAuthService();
    }
    return googleOAuthService.openInSystemBrowser(url);
  });
}

// ─── Global User-Agent Fallback ────────────────────────────────
app.userAgentFallback = CHROME_UA;

// ─── App Lifecycle ──────────────────────────────────────────────
app.whenReady().then(async () => {
  setupCertificateHandling();
  googleOAuthService = new GoogleOAuthService();
  googleOAuthService.onStatusChanged((status) => {
    if (toolbarView && !toolbarView.webContents.isDestroyed()) {
      toolbarView.webContents.send(IPC.AUTH_STATUS_CHANGED, status);
    }
  });
  registerIpcHandlers();
  registerWindowControls();
  setupDownloadListener();
  await createMainWindow();

  // ════════════════════════════════════════════════════════════════
  // GLOBAL: Intercept EVERY new window / external navigation event
  // across ALL WebContents in the app.
  //
  // This ensures:
  //   - window.open() calls → open as new Muthu Browser tab
  //   - target="_blank" links → open as new Muthu Browser tab
  //   - OAuth / login popups → open as new Muthu Browser tab
  //   - External protocol links → handled by Muthu Browser
  //   - NOTHING opens in Edge, Chrome, or any system browser
  // ════════════════════════════════════════════════════════════════
  app.on('web-contents-created', (_event, contents) => {
    // Intercept window.open / target=_blank / popups
    contents.setWindowOpenHandler(({ url, features }) => {
      if (url.startsWith('muthu-action:')) {
        console.warn('[Security] Denied untrusted web contents attempt to invoke muthu-action: via window.open');
        return { action: 'deny' };
      }

      if (!shouldOpenInMuthu(url)) return { action: 'allow' };

      const ownerPartition = contents.session === session.fromPartition('muthu-incognito')
        ? 'muthu-incognito'
        : 'persist:muthu';

      // Allow OAuth & Auth popups to preserve window.opener and postMessage
      if (isAuthOrPopup(url, features)) {
        console.log(`[Muthu] Allowing OAuth / Auth popup window: ${url}`);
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
              partition: ownerPartition,
            },
          },
        };
      }

      console.log(`[Muthu] Intercepted new-window → tab: ${url}`);
      setImmediate(() => {
        if (tabManager) tabManager.createTab(url, ownerPartition === 'muthu-incognito');
      });
      return { action: 'deny' };
    });

    // Prevent unauthorized <webview> tag creation
    contents.on('will-attach-webview', (event) => {
      event.preventDefault();
      console.warn('[Security] Prevented unauthorized <webview> attachment');
    });

    // Block unsafe custom or script schemes in any sub-frame navigation
    contents.on('will-navigate', (event, url) => {
      if (url.startsWith('muthu-action:') || url.startsWith('javascript:') || url.startsWith('vbscript:')) {
        event.preventDefault();
      }
    });
  });

  // Intercept OS-level "open URL" requests (e.g. mailto: links, custom protocols)
  // Redirect http/https to a new Muthu Browser tab instead of opening Edge
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      if (tabManager) tabManager.createTab(url);
    } else if (isSafeExternalProtocol(url)) {
      shell.openExternal(url).catch(() => {});
    } else {
      console.warn(`[Security] Blocked unsafe external protocol request: ${url}`);
    }
  });

  app.on('activate', () => {
    if (!mainWindow) createMainWindow();
  });
});

app.on('before-quit', async () => {
  try {
    await vpnController?.shutdown();
  } catch {
    // Ignore tunnel cleanup errors on quit
  }
  try {
    googleOAuthService?.cancelFlow();
  } catch {
    // Ignore OAuth cleanup errors on quit
  }
  if (settingsStore) {
    const clearCookies = settingsStore.get('clearCookiesOnExit');
    const clearCache = settingsStore.get('clearCacheOnExit');
    if (clearCookies || clearCache) {
      await handleClearBrowsingData({
        cookies: clearCookies,
        cache: clearCache,
        localStorage: false,
        indexedDB: false,
        serviceWorkers: false,
      });
    }
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
