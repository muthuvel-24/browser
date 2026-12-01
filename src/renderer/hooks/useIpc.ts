/**
 * Muthu Browser — useIpc React Hook with Fallback Web Engine
 *
 * Provides reactive state for all IPC-driven data:
 * tabs, VPN status, adblock stats, and memory stats.
 * Automatically handles IPC communication in Electron AND provides full
 * interactive state fallbacks when running in standalone web mode (http://localhost:5174)!
 */

import { useState, useEffect, useCallback } from 'react';
import type {
  TabInfo,
  VpnStatus,
  AdBlockStats,
  MemoryStats,
  DownloadItemInfo,
  FindMatchInfo,
  VpnRegion,
  BrowserSettings,
  ClearDataOptions,
} from '../../main/types';
import { isApprovedGoogleAuthUrl } from '../../shared/auth-utils';

/** Default settings fallback */
const DEFAULT_SETTINGS_STATE: BrowserSettings = {
  searchEngine: 'google',
  homepage: 'speeddial',
  startupBehavior: 'newTab',
  theme: 'dark',
  fontSize: 'medium',
  zoomLevel: 100,
  httpsOnlyMode: true,
  safeBrowsing: true,
  blockThirdPartyCookies: false,
  doNotTrack: true,
  clearCookiesOnExit: false,
  clearHistoryOnExit: false,
  clearCacheOnExit: false,
  fingerprintProtection: true,
  adBlockerEnabled: true,
  adBlockerWhitelist: [],
  downloadPath: '',
  askBeforeDownload: true,
  warnDangerousDownloads: true,
  blockPopups: true,
  blockAutoplay: false,
  enableJavascript: true,
  vpnAutoConnect: false,
  vpnDefaultRegion: 'US',
};

/** Default initial tab for web standalone mode — just one New Tab */
const DEFAULT_INITIAL_TABS: TabInfo[] = [
  {
    id: 'tab-google',
    url: 'speeddial',
    title: 'New Tab',
    favicon: '',
    status: 'active',
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isPrivate: false,
  },
];

/** Default VPN status */
const DEFAULT_VPN_STATUS: VpnStatus = {
  enabled: false,
  region: 'US',
  state: 'disconnected',
  endpoint: 'none',
};

/** Default AdBlock stats */
const DEFAULT_ADBLOCK_STATS: AdBlockStats = {
  totalBlocked: 14,
  sessionBlocked: 14,
  perTab: {},
};

/** Default Memory stats */
const DEFAULT_MEMORY_STATS: MemoryStats = {
  sleepingTabs: 0,
  discardedTabs: 0,
  activeTabs: 1,
  totalTabs: 1,
  browserProcessMB: 120,
  processMemoryMB: 120,
  renderersMemoryMB: 160,
  totalSuiteMemoryMB: 280,
  systemTotalMB: 16384,
  systemFreeMB: 8192,
  estimatedSavedMB: 0,
  cpuPercent: 1.2,
  pressureLevel: 'normal',
};

/** Determine clean display URL / normalizer */
function normalizeClientUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return 'speeddial';
  if (trimmed === 'speeddial' || trimmed === 'about:blank') return trimmed;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  if (trimmed.includes('.') && !trimmed.includes(' ')) return 'https://' + trimmed;
  return 'https://www.google.com/search?q=' + encodeURIComponent(trimmed);
}

export interface IpcState {
  tabs: TabInfo[];
  activeTabId: string | null;
  vpnStatus: VpnStatus;
  adBlockStats: AdBlockStats;
  memoryStats: MemoryStats;
  downloads: DownloadItemInfo[];
  findMatchInfo: FindMatchInfo | null;
  settings: BrowserSettings;
}

export function useIpc(): IpcState & {
  createTab: (url?: string) => void;
  createPrivateTab: (url?: string) => void;
  closeTab: (tabId: string) => void;
  switchTab: (tabId: string) => void;
  navigateTo: (url: string) => void;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  stopLoading: () => void;
  vpnEnable: (region: string) => void;
  vpnDisable: () => void;
  proxyEnable: (config?: { protocol?: 'http' | 'https' | 'socks5'; host?: string; port?: number; region?: VpnRegion }) => Promise<VpnStatus | undefined>;
  proxyDisable: () => Promise<VpnStatus | undefined>;
  restoreTab: (tabId: string) => void;
  findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean }) => void;
  findStop: (action?: 'clearSelection' | 'keepSelection' | 'activateSelection') => void;
  zoomIn: () => void;
  zoomOut: () => void;
  zoomReset: () => void;
  toggleDevTools: () => void;
  updateSetting: (key: string, value: unknown) => void;
  updateAllSettings: (partial: Partial<BrowserSettings>) => void;
  resetSettings: () => void;
  clearBrowsingData: (options: ClearDataOptions) => void;
  duplicateTab: (tabId: string) => void;
  restoreClosedTab: () => void;
  permissionPrompt: any;
  respondPermission: (id: string, decision: 'allow' | 'block', remember: boolean) => void;
  privacyStats: any;
  getSitePrivacyStats: (domain: string) => Promise<any>;
  toggleSiteShield: (domain: string, enabled: boolean) => Promise<void>;
  aiSearch: (query: string) => Promise<any>;
  aiSummarizePage: (title: string, url: string, content: string) => Promise<string>;
  aiExplainText: (text: string, context?: string) => Promise<string>;
  aiAskQuestion: (question: string, content: string) => Promise<string>;
  aiExtractPoints: (content: string) => Promise<string>;
  runBenchmark: () => Promise<any>;
  openExternalAuth: (url: string) => Promise<boolean>;
} {
  const [tabs, setTabs] = useState<TabInfo[]>(DEFAULT_INITIAL_TABS);
  const [activeTabId, setActiveTabId] = useState<string | null>('tab-google');
  const [vpnStatus, setVpnStatus] = useState<VpnStatus>(DEFAULT_VPN_STATUS);
  const [adBlockStats, setAdBlockStats] = useState<AdBlockStats>(DEFAULT_ADBLOCK_STATS);
  const [memoryStats, setMemoryStats] = useState<MemoryStats>(DEFAULT_MEMORY_STATS);
  const [downloads, setDownloads] = useState<DownloadItemInfo[]>([]);
  const [findMatchInfo, setFindMatchInfo] = useState<FindMatchInfo | null>(null);
  const [settings, setSettings] = useState<BrowserSettings>(DEFAULT_SETTINGS_STATE);
  const [permissionPrompt, setPermissionPrompt] = useState<any>(null);
  const [privacyStats, setPrivacyStats] = useState<any>(null);

  const getApi = () => typeof window !== 'undefined' ? window.muthuAPI : undefined;

  // ─── Subscribe to Main Process Events ────────────────────────
  useEffect(() => {
    const api = getApi();
    if (!api) return;

    const unsubTabs = api.onTabUpdated((updatedTabs) => {
      setTabs(updatedTabs);
      const active = updatedTabs.find((t) => t.status === 'active') ?? updatedTabs[0];
      if (active) setActiveTabId(active.id);
    });

    const unsubVpn = api.onVpnStatusChanged((status) => {
      setVpnStatus(status);
    });

    const unsubAdBlock = api.onAdBlockStatsUpdated((stats) => {
      setAdBlockStats(stats);
    });

    const unsubMemory = api.onMemoryStatsUpdated((stats) => {
      setMemoryStats(stats);
    });

    const unsubDownloads = api.onDownloadUpdated?.((dlList) => {
      setDownloads(dlList);
    });

    const unsubFind = api.onFindMatch?.((info) => {
      setFindMatchInfo(info);
    });

    const unsubSettings = api.onSettingsChanged?.((newSettings) => {
      setSettings((prev) => ({ ...prev, ...(newSettings as Partial<BrowserSettings>) }));
    });

    api.getTabList().then((initialTabs) => {
      if (initialTabs && initialTabs.length > 0) {
        setTabs(initialTabs);
        const active = initialTabs.find((t) => t.status === 'active') ?? initialTabs[0];
        if (active) setActiveTabId(active.id);
      }
    }).catch((err) => console.warn('[useIpc] getTabList error:', err));

    api.getVpnStatus().then((status) => {
      if (status) setVpnStatus(status);
    }).catch((err) => console.warn('[useIpc] getVpnStatus error:', err));

    api.getAdBlockStats().then((stats) => {
      if (stats) setAdBlockStats(stats);
    }).catch((err) => console.warn('[useIpc] getAdBlockStats error:', err));

    api.getMemoryStats().then((stats) => {
      if (stats) setMemoryStats(stats);
    }).catch((err) => console.warn('[useIpc] getMemoryStats error:', err));

    api.getAllSettings?.().then((all) => {
      if (all && Object.keys(all).length > 0) {
        setSettings((prev) => ({ ...prev, ...(all as Partial<BrowserSettings>) }));
      }
    }).catch((err) => console.warn('[useIpc] getAllSettings error:', err));

    const unsubPerm = api.onPermissionRequest?.((prompt: any) => {
      setPermissionPrompt(prompt);
    });

    const unsubPriv = api.onPrivacyStatsUpdated?.((stats: any) => {
      setPrivacyStats(stats);
    });

    return () => {
      unsubTabs();
      unsubVpn();
      unsubAdBlock();
      unsubMemory();
      unsubDownloads?.();
      unsubFind?.();
      unsubSettings?.();
      unsubPerm?.();
      unsubPriv?.();
    };
  }, []);

  // ─── Action Callbacks with Full Standalone Fallbacks ────────
  const createTab = useCallback((url?: string) => {
    const api = getApi();
    if (api) {
      api.createTab(url).catch((err) => console.warn('[useIpc] createTab error:', err));
    } else {
      const newId = `tab-${Date.now()}`;
      const targetUrl = normalizeClientUrl(url || 'speeddial');
      const newTab: TabInfo = {
        id: newId,
        url: targetUrl,
        title: targetUrl === 'speeddial' ? 'New Tab' : targetUrl,
        favicon: '',
        status: 'active',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isPrivate: false,
      };
      setTabs((prev) => [...prev.map((t) => ({ ...t, status: 'background' as const })), newTab]);
      setActiveTabId(newId);
    }
  }, []);

  const createPrivateTab = useCallback((url?: string) => {
    const api = getApi();
    if (api) {
      api.createPrivateTab(url).catch((err) => console.warn('[useIpc] createPrivateTab error:', err));
    } else {
      const newId = `tab-private-${Date.now()}`;
      const targetUrl = normalizeClientUrl(url || 'speeddial');
      const newTab: TabInfo = {
        id: newId,
        url: targetUrl,
        title: 'New Incognito Tab',
        favicon: '',
        status: 'active',
        isLoading: false,
        canGoBack: false,
        canGoForward: false,
        isPrivate: true,
      };
      setTabs((prev) => [...prev.map((t) => ({ ...t, status: 'background' as const })), newTab]);
      setActiveTabId(newId);
    }
  }, []);

  const closeTab = useCallback((tabId: string) => {
    const api = getApi();
    if (api) {
      api.closeTab(tabId).catch((err) => console.warn('[useIpc] closeTab error:', err));
    } else {
      setTabs((prev) => {
        const filtered = prev.filter((t) => t.id !== tabId);
        if (filtered.length === 0) {
          const fresh = { ...DEFAULT_INITIAL_TABS[0], id: `tab-${Date.now()}` };
          setActiveTabId(fresh.id);
          return [fresh];
        }
        const activeRemaining = filtered.find((t) => t.status === 'active') ?? filtered[0];
        activeRemaining.status = 'active';
        setActiveTabId(activeRemaining.id);
        return [...filtered];
      });
    }
  }, []);

  const switchTab = useCallback((tabId: string) => {
    const api = getApi();
    if (api) {
      api.switchTab(tabId).catch((err) => console.warn('[useIpc] switchTab error:', err));
    } else {
      setActiveTabId(tabId);
      setTabs((prev) =>
        prev.map((t) => ({ ...t, status: t.id === tabId ? 'active' : 'background' }))
      );
    }
  }, []);

  const navigateTo = useCallback((url: string) => {
    const targetUrl = normalizeClientUrl(url);
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';

    if (api) {
      api.navigateTo(targetId, targetUrl).catch((err) => console.warn('[useIpc] navigateTo error:', err));
    }

    // Always update local React tabs state so web standalone mode and active state sync instantly
    setTabs((prev) => {
      if (prev.length === 0) {
        return [{
          id: 'tab-1',
          url: targetUrl,
          title: targetUrl === 'speeddial' ? 'New Tab' : targetUrl,
          favicon: '',
          status: 'active',
          isLoading: false,
          canGoBack: false,
          canGoForward: false,
          isPrivate: false,
        }];
      }
      return prev.map((t) => {
        if (t.id === targetId || t.status === 'active') {
          return {
            ...t,
            url: targetUrl,
            title: targetUrl === 'speeddial' ? 'New Tab' : targetUrl,
          };
        }
        return t;
      });
    });
  }, [activeTabId, tabs]);

  const goBack = useCallback(() => {
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';
    if (api) api.goBack(targetId).catch((err) => console.warn('[useIpc] goBack error:', err));
  }, [activeTabId, tabs]);

  const goForward = useCallback(() => {
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';
    if (api) api.goForward(targetId).catch((err) => console.warn('[useIpc] goForward error:', err));
  }, [activeTabId, tabs]);

  const reload = useCallback(() => {
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';
    if (api) api.reload(targetId).catch((err) => console.warn('[useIpc] reload error:', err));
  }, [activeTabId, tabs]);

  const stopLoading = useCallback(() => {
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';
    if (api) api.stopLoading(targetId).catch((err) => console.warn('[useIpc] stopLoading error:', err));
  }, [activeTabId, tabs]);

  const vpnEnable = useCallback((region: string) => {
    const api = getApi();
    if (api) {
      api.vpnEnable(region as VpnRegion).then((newStatus) => {
        if (newStatus) setVpnStatus(newStatus);
      }).catch(() => {
        setVpnStatus({ enabled: false, region: region as VpnRegion, state: 'error', endpoint: 'Not configured', message: 'VPN setup failed.' });
      });
    } else {
      setVpnStatus({ enabled: false, region: region as VpnRegion, state: 'error', endpoint: 'Not available in browser preview.' });
    }
  }, []);

  const vpnDisable = useCallback(() => {
    const api = getApi();
    if (api) {
      api.vpnDisable().then((newStatus) => {
        if (newStatus) setVpnStatus(newStatus);
      }).catch(() => {
        setVpnStatus({ enabled: false, region: 'US', state: 'disconnected', mode: 'direct', verified: false, transportEncrypted: false, endpoint: 'Direct connection' });
      });
    } else {
      setVpnStatus({ enabled: false, region: 'US', state: 'disconnected', mode: 'direct', verified: false, transportEncrypted: false, endpoint: 'Direct connection' });
    }
  }, []);

  const proxyEnable = useCallback(async (config?: { protocol?: 'http' | 'https' | 'socks5'; host?: string; port?: number; region?: VpnRegion }) => {
    const api = getApi();
    if (api?.proxyEnable) {
      const next = await api.proxyEnable(config);
      if (next) setVpnStatus(next);
      return next;
    }
    const errStatus: VpnStatus = { enabled: false, region: 'US', state: 'error', mode: 'direct', verified: false, transportEncrypted: false, endpoint: 'Unavailable in browser preview' };
    setVpnStatus(errStatus);
    return errStatus;
  }, []);

  const proxyDisable = useCallback(async () => {
    const api = getApi();
    if (api?.proxyDisable) {
      const next = await api.proxyDisable();
      if (next) setVpnStatus(next);
      return next;
    }
    return undefined;
  }, []);

  const restoreTab = useCallback((tabId: string) => {
    getApi()?.restoreTab(tabId).catch((err) => console.warn('[useIpc] restoreTab error:', err));
  }, []);

  const findInPage = useCallback((text: string, options?: { forward?: boolean; findNext?: boolean }) => {
    getApi()?.findInPage(text, options).catch((err) => console.warn('[useIpc] findInPage error:', err));
  }, []);

  const findStop = useCallback((action?: 'clearSelection' | 'keepSelection' | 'activateSelection') => {
    getApi()?.findStop(action).catch((err) => console.warn('[useIpc] findStop error:', err));
  }, []);

  const zoomIn = useCallback(() => {
    getApi()?.zoomIn().catch((err) => console.warn('[useIpc] zoomIn error:', err));
  }, []);

  const zoomOut = useCallback(() => {
    getApi()?.zoomOut().catch((err) => console.warn('[useIpc] zoomOut error:', err));
  }, []);

  const zoomReset = useCallback(() => {
    getApi()?.zoomReset().catch((err) => console.warn('[useIpc] zoomReset error:', err));
  }, []);

  const toggleDevTools = useCallback(() => {
    getApi()?.toggleDevTools().catch((err) => console.warn('[useIpc] toggleDevTools error:', err));
  }, []);

  const updateSetting = useCallback((key: string, value: unknown) => {
    const api = getApi();
    if (api) {
      api.setSetting(key, value).catch((err) => console.warn('[useIpc] setSetting error:', err));
    }
    setSettings((prev) => ({ ...prev, [key]: value }));
  }, []);

  const updateAllSettings = useCallback((partial: Partial<BrowserSettings>) => {
    const api = getApi();
    if (api) {
      api.setAllSettings(partial as Record<string, unknown>).catch((err) => console.warn('[useIpc] setAllSettings error:', err));
    }
    setSettings((prev) => ({ ...prev, ...partial }));
  }, []);

  const resetSettings = useCallback(() => {
    const api = getApi();
    if (api) {
      api.resetSettings().catch((err) => console.warn('[useIpc] resetSettings error:', err));
    }
    setSettings(DEFAULT_SETTINGS_STATE);
  }, []);

  const clearBrowsingData = useCallback((options: ClearDataOptions) => {
    const api = getApi();
    if (api) {
      api.clearBrowsingData(options as unknown as Record<string, boolean>).catch((err) => console.warn('[useIpc] clearBrowsingData error:', err));
    }
  }, []);

  const duplicateTab = useCallback((tabId: string) => {
    const api = getApi();
    api?.duplicateTab?.(tabId).catch((err) => console.warn('[useIpc] duplicateTab error:', err));
  }, []);

  const restoreClosedTab = useCallback(() => {
    const api = getApi();
    api?.restoreClosedTab?.().catch((err) => console.warn('[useIpc] restoreClosedTab error:', err));
  }, []);

  const respondPermission = useCallback((id: string, decision: 'allow' | 'block', remember: boolean) => {
    setPermissionPrompt(null);
    const api = getApi();
    api?.respondPermission?.(id, decision, remember).catch((err) => console.warn('[useIpc] respondPermission error:', err));
  }, []);

  const getSitePrivacyStats = useCallback(async (domain: string) => {
    const api = getApi();
    if (api?.getSitePrivacyStats) {
      return api.getSitePrivacyStats(domain);
    }
    return { domain, adsBlocked: 0, trackersBlocked: 0, thirdPartyBlocked: 0, cookiesBlocked: 0, shieldEnabled: true };
  }, []);

  const toggleSiteShield = useCallback(async (domain: string, enabled: boolean) => {
    const api = getApi();
    await api?.toggleSiteShield?.(domain, enabled);
  }, []);

  const aiSearch = useCallback(async (query: string) => {
    const api = getApi();
    return api?.aiSearch?.(query);
  }, []);

  const aiSummarizePage = useCallback(async (title: string, url: string, content: string) => {
    const api = getApi();
    if (api?.aiSummarizePage) return api.aiSummarizePage(title, url, content);
    return 'Summary unavailable.';
  }, []);

  const aiExplainText = useCallback(async (text: string, context?: string) => {
    const api = getApi();
    if (api?.aiExplainText) return api.aiExplainText(text, context);
    return 'Explanation unavailable.';
  }, []);

  const aiAskQuestion = useCallback(async (question: string, content: string) => {
    const api = getApi();
    if (api?.aiAskQuestion) return api.aiAskQuestion(question, content);
    return 'Answer unavailable.';
  }, []);

  const aiExtractPoints = useCallback(async (content: string) => {
    const api = getApi();
    if (api?.aiExtractPoints) return api.aiExtractPoints(content);
    return 'Points extraction unavailable.';
  }, []);

  const runBenchmark = useCallback(async () => {
    const api = getApi();
    return api?.runBenchmark?.();
  }, []);

  const openExternalAuth = useCallback(async (url: string): Promise<boolean> => {
    if (!isApprovedGoogleAuthUrl(url)) {
      return false;
    }
    const api = getApi();
    if (api?.openExternalAuth) {
      return api.openExternalAuth(url);
    }
    window.open(url, '_blank', 'noopener,noreferrer');
    return true;
  }, []);

  return {
    tabs,
    activeTabId,
    vpnStatus,
    adBlockStats,
    memoryStats,
    downloads,
    findMatchInfo,
    settings,
    permissionPrompt,
    privacyStats,
    createTab,
    createPrivateTab,
    closeTab,
    switchTab,
    navigateTo,
    goBack,
    goForward,
    reload,
    stopLoading,
    vpnEnable,
    vpnDisable,
    proxyEnable,
    proxyDisable,
    restoreTab,
    findInPage,
    findStop,
    zoomIn,
    zoomOut,
    zoomReset,
    toggleDevTools,
    updateSetting,
    updateAllSettings,
    resetSettings,
    clearBrowsingData,
    duplicateTab,
    restoreClosedTab,
    respondPermission,
    getSitePrivacyStats,
    toggleSiteShield,
    aiSearch,
    aiSummarizePage,
    aiExplainText,
    aiAskQuestion,
    aiExtractPoints,
    runBenchmark,
    openExternalAuth,
  };
}
