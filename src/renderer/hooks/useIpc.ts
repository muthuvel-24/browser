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
  TabSearchState,
  VpnStatus,
  VpnProfileSummary,
  BrowserLayoutRequest,
  BrowserLayoutState,
  AdBlockStats,
  MemoryStats,
  DownloadItemInfo,
  FindMatchInfo,
  VpnRegion,
  BrowserSettings,
  ClearDataOptions,
} from '../../main/types';
import type { OAuthStatusSummary, AuthFlowResult } from '../../main/google-oauth-service';
import type { AiSearchResult } from '../../main/search-client';
import { SEARCH_ENGINE_URLS, type SearchEngine } from '../../main/settings-types';
import { isApprovedGoogleAuthUrl } from '../../shared/auth-utils';

/** Default settings fallback */
const DEFAULT_SETTINGS_STATE: BrowserSettings = {
  searchEngine: 'muthu',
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

const DEFAULT_AUTH_STATUS: OAuthStatusSummary = {
  authenticated: false,
  expired: false,
  needsReauth: false,
  hasRefreshToken: false,
  storageBackend: 'memory-only',
  websiteSessionSupported: false,
  account: null,
  note: 'Desktop Google OAuth is separate from Google website sign-in sessions in embedded web tabs.',
};

/** Determine clean display URL / normalizer respecting active SearchEngine setting */
function normalizeClientUrl(input: string, searchEngine: SearchEngine = 'muthu'): string {
  const trimmed = input.trim();
  if (!trimmed) return 'speeddial';
  const lower = trimmed.toLowerCase();
  if (trimmed === 'speeddial' || trimmed === 'about:blank') return trimmed;
  if (lower.startsWith('muthu://search')) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^localhost(:\d+)?(\/\S*)?$/i.test(trimmed)) return 'http://' + trimmed;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(trimmed)) return 'https://' + trimmed;
  const template = SEARCH_ENGINE_URLS[searchEngine] || SEARCH_ENGINE_URLS.muthu;
  return template + encodeURIComponent(trimmed);
}

export interface IpcState {
  tabs: TabInfo[];
  activeTabId: string | null;
  vpnStatus: VpnStatus;
  vpnProfiles: VpnProfileSummary[];
  activeVpnProfileId: string | null;
  authStatus: OAuthStatusSummary;
  tabSearchStates: Record<string, TabSearchState>;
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
  setLayout: (layout: Partial<BrowserLayoutRequest>) => Promise<BrowserLayoutState | null>;
  vpnEnable: (arg?: VpnRegion | { region?: VpnRegion; profileId?: string }) => Promise<VpnStatus | undefined>;
  vpnDisable: () => void;
  vpnSelectProfile: () => Promise<{
    canceled: boolean;
    error?: string;
    activeSwitchBlocked?: boolean;
    message?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
    status?: VpnStatus;
  }>;
  vpnSetActiveProfile: (profileId: string) => Promise<{
    ok?: boolean;
    error?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
    status?: VpnStatus;
  }>;
  vpnRemoveProfile: (profileId: string) => Promise<{
    ok?: boolean;
    error?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
    status?: VpnStatus;
  }>;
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
  executeSearch: (query: string, tabId?: string) => Promise<TabSearchState | AiSearchResult | null>;
  aiSearch: (query: string) => Promise<any>;
  aiSummarizePage: (title: string, url: string, content: string) => Promise<string>;
  aiExplainText: (text: string, context?: string) => Promise<string>;
  aiAskQuestion: (question: string, content: string) => Promise<string>;
  aiExtractPoints: (content: string) => Promise<string>;
  runBenchmark: () => Promise<any>;
  openExternalAuth: (url: string) => Promise<boolean>;
  authSignIn: (options?: { clientId?: string; scopes?: string[] }) => Promise<AuthFlowResult>;
  authRefresh: () => Promise<AuthFlowResult>;
  authSignOut: () => Promise<OAuthStatusSummary>;
  authRefreshStatus: () => Promise<OAuthStatusSummary>;
} {
  const [tabs, setTabs] = useState<TabInfo[]>(DEFAULT_INITIAL_TABS);
  const [activeTabId, setActiveTabId] = useState<string | null>('tab-google');
  const [vpnStatus, setVpnStatus] = useState<VpnStatus>(DEFAULT_VPN_STATUS);
  const [vpnProfiles, setVpnProfiles] = useState<VpnProfileSummary[]>([]);
  const [activeVpnProfileId, setActiveVpnProfileId] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<OAuthStatusSummary>(DEFAULT_AUTH_STATUS);
  const [tabSearchStates, setTabSearchStates] = useState<Record<string, TabSearchState>>({});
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
      setTabSearchStates((prev) => {
        const next = { ...prev };
        for (const tab of updatedTabs) {
          if (tab.searchState) {
            next[tab.id] = tab.searchState;
          }
        }
        return next;
      });
      const active = updatedTabs.find((t) => t.status === 'active') ?? updatedTabs[0];
      if (active) setActiveTabId(active.id);
    });

    const unsubSearchState = api.onSearchStateUpdated?.((state) => {
      setTabSearchStates((prev) => {
        const existing = prev[state.tabId];
        if (existing && state.requestId < existing.requestId) return prev;
        return { ...prev, [state.tabId]: state };
      });
    });

    const unsubAuth = api.onAuthStatusChanged?.((status) => {
      setAuthStatus(status);
    });

    const unsubVpn = api.onVpnStatusChanged((status) => {
      setVpnStatus(status);
      if (status?.selectedProfile?.id) {
        setActiveVpnProfileId(status.selectedProfile.id);
      }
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
        const searchMap: Record<string, TabSearchState> = {};
        for (const tab of initialTabs) {
          if (tab.searchState) searchMap[tab.id] = tab.searchState;
        }
        if (Object.keys(searchMap).length > 0) {
          setTabSearchStates((prev) => ({ ...prev, ...searchMap }));
        }
        const active = initialTabs.find((t) => t.status === 'active') ?? initialTabs[0];
        if (active) setActiveTabId(active.id);
      }
    }).catch((err) => console.warn('[useIpc] getTabList error:', err));

    api.getVpnStatus().then((status) => {
      if (status) setVpnStatus(status);
    }).catch((err) => console.warn('[useIpc] getVpnStatus error:', err));

    api.vpnListProfiles?.().then((res) => {
      if (res) {
        setVpnProfiles(res.profiles || []);
        setActiveVpnProfileId(res.activeProfileId ?? null);
      }
    }).catch(() => {});

    api.authGetStatus?.().then((status) => {
      if (status) setAuthStatus(status);
    }).catch((err) => console.warn('[useIpc] authGetStatus error:', err));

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
      unsubSearchState?.();
      unsubAuth?.();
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

  const executeSearch = useCallback(async (query: string, explicitTabId?: string): Promise<TabSearchState | AiSearchResult | null> => {
    const trimmed = query.trim();
    const api = getApi();
    const targetId = explicitTabId || activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || 'tab-google';

    if (api?.executeSearch) {
      return api.executeSearch({ query: trimmed, tabId: targetId });
    }

    // Standalone web preview mode: hit backend endpoint honestly without demo fallback
    const requestId = Date.now();
    setTabSearchStates((prev) => ({
      ...prev,
      [targetId]: {
        tabId: targetId,
        requestId,
        query: trimmed,
        status: 'loading',
        result: prev[targetId]?.result ?? null,
      },
    }));

    try {
      const res = await fetch(`http://localhost:8080/api/v1/search?q=${encodeURIComponent(trimmed)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        const errResult: AiSearchResult = {
          query: trimmed,
          aiAnswer: { text: '', citations: [], hasSufficientEvidence: false, synthesized: false },
          sources: [],
          webResults: [],
          relatedQueries: [],
          backendStatus: 'offline',
          isOfflineFallback: true,
          backendMessage: `Muthu Search Backend returned HTTP ${res.status}.`,
        };
        const nextState: TabSearchState = {
          tabId: targetId,
          requestId,
          query: trimmed,
          status: 'error',
          result: errResult,
          errorMessage: errResult.backendMessage,
        };
        setTabSearchStates((prev) => ({ ...prev, [targetId]: nextState }));
        return nextState;
      }
      const raw = (await res.json()) as AiSearchResult;
      const status = raw.sources?.length || raw.webResults?.length || raw.aiAnswer?.text ? 'success' : 'empty';
      const nextState: TabSearchState = {
        tabId: targetId,
        requestId,
        query: trimmed,
        status,
        result: { ...raw, backendStatus: 'online', isOfflineFallback: false },
      };
      setTabSearchStates((prev) => ({ ...prev, [targetId]: nextState }));
      return nextState;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Search backend unreachable';
      const errResult: AiSearchResult = {
        query: trimmed,
        aiAnswer: { text: '', citations: [], hasSufficientEvidence: false, synthesized: false },
        sources: [],
        webResults: [],
        relatedQueries: [],
        backendStatus: 'offline',
        isOfflineFallback: true,
        backendMessage: `Muthu Search Backend is unreachable: ${msg}`,
      };
      const nextState: TabSearchState = {
        tabId: targetId,
        requestId,
        query: trimmed,
        status: 'error',
        result: errResult,
        errorMessage: errResult.backendMessage,
      };
      setTabSearchStates((prev) => ({ ...prev, [targetId]: nextState }));
      return nextState;
    }
  }, [activeTabId, tabs]);

  const navigateTo = useCallback((url: string) => {
    const targetUrl = normalizeClientUrl(url, settings.searchEngine);
    const api = getApi();
    const targetId = activeTabId || tabs.find((t) => t.status === 'active')?.id || tabs[0]?.id || '';

    if (api) {
      api.navigateTo(targetId, targetUrl).catch((err) => console.warn('[useIpc] navigateTo error:', err));
    } else if (targetUrl.toLowerCase().startsWith('muthu://search')) {
      try {
        const parsed = new URL(targetUrl);
        const q = parsed.searchParams.get('q') ?? '';
        void executeSearch(q, targetId || 'tab-google');
      } catch {
        // ignore invalid search URL
      }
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
  }, [activeTabId, tabs, settings.searchEngine, executeSearch]);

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

  const setLayout = useCallback(async (layout: Partial<BrowserLayoutRequest>): Promise<BrowserLayoutState | null> => {
    const api = getApi();
    if (api?.setLayout) {
      return api.setLayout(layout);
    }
    if (api?.setToolbarHeight && typeof layout.toolbarVisualHeight === 'number') {
      await api.setToolbarHeight(layout.toolbarVisualHeight);
    }
    return null;
  }, []);

  const vpnSelectProfile = useCallback(async () => {
    const api = getApi();
    if (api?.vpnSelectProfile) {
      const res = await api.vpnSelectProfile();
      if (res) {
        setVpnProfiles(res.profiles || []);
        setActiveVpnProfileId(res.activeProfileId ?? null);
        if (res.status) setVpnStatus(res.status);
      }
      return res;
    }
    return {
      canceled: true,
      error: 'WireGuard profile selection is available in the desktop Electron app.',
      profiles: vpnProfiles,
      activeProfileId: activeVpnProfileId,
    };
  }, [vpnProfiles, activeVpnProfileId]);

  const vpnSetActiveProfile = useCallback(async (profileId: string) => {
    const api = getApi();
    if (api?.vpnSetActiveProfile) {
      const res = await api.vpnSetActiveProfile(profileId);
      if (res) {
        setVpnProfiles(res.profiles || []);
        setActiveVpnProfileId(res.activeProfileId ?? null);
        if (res.status) setVpnStatus(res.status);
      }
      return res;
    }
    return {
      ok: false,
      error: 'WireGuard profile management is available in the desktop Electron app.',
      profiles: vpnProfiles,
      activeProfileId: activeVpnProfileId,
    };
  }, [vpnProfiles, activeVpnProfileId]);

  const vpnRemoveProfile = useCallback(async (profileId: string) => {
    const api = getApi();
    if (api?.vpnRemoveProfile) {
      const res = await api.vpnRemoveProfile(profileId);
      if (res) {
        setVpnProfiles(res.profiles || []);
        setActiveVpnProfileId(res.activeProfileId ?? null);
        if (res.status) setVpnStatus(res.status);
      }
      return res;
    }
    return {
      ok: false,
      error: 'WireGuard profile management is available in the desktop Electron app.',
      profiles: vpnProfiles,
      activeProfileId: activeVpnProfileId,
    };
  }, [vpnProfiles, activeVpnProfileId]);

  const vpnEnable = useCallback(async (arg?: VpnRegion | { region?: VpnRegion; profileId?: string }) => {
    const api = getApi();
    const targetRegion: VpnRegion = typeof arg === 'string' ? arg : (arg?.region || 'US');
    if (api) {
      try {
        const newStatus = await api.vpnEnable(arg as any);
        if (newStatus) {
          setVpnStatus(newStatus);
          if (newStatus.selectedProfile?.id) {
            setActiveVpnProfileId(newStatus.selectedProfile.id);
          }
        }
        return newStatus;
      } catch {
        const failStatus: VpnStatus = { enabled: false, region: targetRegion, state: 'error', endpoint: 'Not configured', message: 'VPN setup failed.' };
        setVpnStatus(failStatus);
        return failStatus;
      }
    }
    const previewErr: VpnStatus = { enabled: false, region: targetRegion, state: 'error', endpoint: 'Not available in browser preview.' };
    setVpnStatus(previewErr);
    return previewErr;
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

  const authRefreshStatus = useCallback(async (): Promise<OAuthStatusSummary> => {
    const api = getApi();
    if (api?.authGetStatus) {
      const status = await api.authGetStatus();
      if (status) setAuthStatus(status);
      return status;
    }
    return authStatus;
  }, [authStatus]);

  const authSignIn = useCallback(async (options?: { clientId?: string; scopes?: string[] }): Promise<AuthFlowResult> => {
    const api = getApi();
    if (!api?.authGoogleSignIn) {
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: 'Desktop Google OAuth requires the Electron desktop shell.',
      };
    }
    const result = await api.authGoogleSignIn(options);
    await authRefreshStatus();
    return result;
  }, [authRefreshStatus]);

  const authRefresh = useCallback(async (): Promise<AuthFlowResult> => {
    const api = getApi();
    if (!api?.authRefreshToken) {
      return {
        success: false,
        authenticated: false,
        websiteSessionSupported: false,
        error: 'Token refresh requires the Electron desktop shell.',
      };
    }
    const result = await api.authRefreshToken();
    await authRefreshStatus();
    return result;
  }, [authRefreshStatus]);

  const authSignOut = useCallback(async (): Promise<OAuthStatusSummary> => {
    const api = getApi();
    if (api?.authSignOut) {
      const next = await api.authSignOut();
      if (next) setAuthStatus(next);
      return next;
    }
    setAuthStatus(DEFAULT_AUTH_STATUS);
    return DEFAULT_AUTH_STATUS;
  }, []);

  return {
    tabs,
    activeTabId,
    vpnStatus,
    vpnProfiles,
    activeVpnProfileId,
    authStatus,
    tabSearchStates,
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
    setLayout,
    vpnEnable,
    vpnDisable,
    vpnSelectProfile,
    vpnSetActiveProfile,
    vpnRemoveProfile,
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
    executeSearch,
    aiSearch,
    aiSummarizePage,
    aiExplainText,
    aiAskQuestion,
    aiExtractPoints,
    runBenchmark,
    openExternalAuth,
    authSignIn,
    authRefresh,
    authSignOut,
    authRefreshStatus,
  };
}
