/**
 * Muthu Browser — Root App Component (Google Chrome Desktop Dark Mode UI Replica)
 *
 * Coordinates:
 * - Separated `toolbarVisualHeight`, `contentTopOffset`, and `coversContentViewport`
 *   so overlays, menus, FindBar, AI Side Panel, and Google Auth banner never get clipped
 *   and never shift unrelated webpage bounds.
 * - Full internal `muthu://search?q=...` rendering via <AiSearchPage />
 * - Desktop Google OAuth account settings UI
 * - WireGuard profile management in VpnModal
 */

import React, { useState, useEffect, useMemo } from 'react';
import { useIpc } from './hooks/useIpc';
import TabBar from './components/TabBar';
import AddressBar from './components/AddressBar';
import BookmarksBar from './components/BookmarksBar';
import VpnModal from './components/VpnModal';
import FindBar from './components/FindBar';
import ChromeNewTabPage from './components/ChromeNewTabPage';
import WebPreviewCard from './components/WebPreviewCard';
import BrowserMenu from './components/BrowserMenu';
import SettingsPage from './components/SettingsPage';
import PermissionPrompt from './components/PermissionPrompt';
import PrivacyDashboard from './components/PrivacyDashboard';
import AiSidePanel from './components/AiSidePanel';
import AiSearchPage from './components/AiSearchPage';
import GoogleAuthNotice from './components/GoogleAuthNotice';
import { isGoogleSignInRejectionUrl } from '../shared/auth-utils';

function parseInternalSearchUrl(rawUrl?: string): { isSearch: boolean; query: string } {
  if (!rawUrl || !rawUrl.toLowerCase().startsWith('muthu://search')) {
    return { isSearch: false, query: '' };
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'muthu:' || parsed.hostname.toLowerCase() !== 'search') {
      return { isSearch: false, query: '' };
    }
    return { isSearch: true, query: (parsed.searchParams.get('q') ?? '').trim() };
  } catch {
    return { isSearch: false, query: '' };
  }
}

const App: React.FC = () => {
  const {
    tabs,
    activeTabId,
    vpnStatus,
    vpnProfiles,
    activeVpnProfileId,
    authStatus,
    tabSearchStates,
    adBlockStats,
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
    findInPage,
    findStop,
    zoomIn,
    zoomOut,
    zoomReset,
    toggleDevTools,
    updateSetting,
    clearBrowsingData,
    duplicateTab,
    restoreClosedTab,
    respondPermission,
    getSitePrivacyStats,
    toggleSiteShield,
    executeSearch,
    aiSummarizePage,
    aiAskQuestion,
    aiExtractPoints,
    runBenchmark,
    openExternalAuth,
    authSignIn,
    authRefresh,
    authSignOut,
  } = useIpc();

  const [showFindBar, setShowFindBar] = useState(false);
  const [showVpnModal, setShowVpnModal] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsSection, setSettingsSection] = useState('general');
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [showPrivacyDashboard, setShowPrivacyDashboard] = useState(false);
  const [currentSiteStats, setCurrentSiteStats] = useState<any>(null);
  const [dismissedAuthUrls, setDismissedAuthUrls] = useState<Set<string>>(new Set());
  const [viewportHeight, setViewportHeight] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 800
  );

  // Track window viewport changes cleanly so fixed overlays/panels update visual height
  useEffect(() => {
    const onResize = () => {
      if (window.innerHeight > 0) setViewportHeight(window.innerHeight);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Find active tab
  const activeTab = tabs.find((t) => t.id === activeTabId);

  // Electron owns remote page content via WebContentsView
  const isElectronShell = typeof window !== 'undefined' && Boolean(window.muthuAPI);

  const parsedSearch = useMemo(() => parseInternalSearchUrl(activeTab?.url), [activeTab?.url]);
  const isSearchTab = parsedSearch.isSearch;
  const activeTabSearchState =
    activeTab?.searchState ?? (activeTabId ? tabSearchStates[activeTabId] : undefined);

  // Check if active tab is speeddial/newtab page
  const isSpeedDial =
    !isSearchTab &&
    (!activeTab || !activeTab.url || activeTab.url === 'speeddial' || activeTab.url === 'about:blank');

  // Detect whether Google embedded authentication was rejected on the current tab
  const isGoogleAuthRejected = Boolean(
    activeTab?.url &&
    isGoogleSignInRejectionUrl(activeTab.url, activeTab.title) &&
    !dismissedAuthUrls.has(activeTab.url)
  );

  // Docked chrome offset (WebContentsView top y-coordinate) stays separate from transient overlays
  const contentTopOffset = isGoogleAuthRejected ? 154 : 110;
  const coversContentViewport = showSettings || isSearchTab;

  useEffect(() => {
    let requiredVisualHeight = contentTopOffset;
    if (coversContentViewport || showAiPanel) {
      requiredVisualHeight = Math.max(contentTopOffset, viewportHeight);
    } else {
      if (showVpnModal) requiredVisualHeight = Math.max(requiredVisualHeight, contentTopOffset + 490);
      if (showPrivacyDashboard) requiredVisualHeight = Math.max(requiredVisualHeight, contentTopOffset + 340);
      if (showMenu) requiredVisualHeight = Math.max(requiredVisualHeight, contentTopOffset + 290);
      if (permissionPrompt) requiredVisualHeight = Math.max(requiredVisualHeight, contentTopOffset + 190);
      if (showFindBar) requiredVisualHeight = Math.max(requiredVisualHeight, contentTopOffset + 60);
    }

    void setLayout({
      toolbarVisualHeight: requiredVisualHeight,
      contentTopOffset,
      coversContentViewport,
    });
  }, [
    contentTopOffset,
    coversContentViewport,
    viewportHeight,
    showSettings,
    showVpnModal,
    showMenu,
    showPrivacyDashboard,
    permissionPrompt,
    showFindBar,
    showAiPanel,
    setLayout,
  ]);

  // Trigger search execution in standalone mode if missing state on a search tab
  useEffect(() => {
    if (
      !isElectronShell &&
      isSearchTab &&
      parsedSearch.query &&
      activeTabId &&
      (!activeTabSearchState || activeTabSearchState.query !== parsedSearch.query)
    ) {
      void executeSearch(parsedSearch.query, activeTabId);
    }
  }, [isElectronShell, isSearchTab, parsedSearch.query, activeTabId, activeTabSearchState, executeSearch]);

  // ─── Global Keyboard Shortcuts ───────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        createTab();
      } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        restoreClosedTab();
      } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        createPrivateTab();
      } else if (e.ctrlKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (activeTabId) closeTab(activeTabId);
      } else if (e.ctrlKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowFindBar((prev) => !prev);
      } else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        const input = document.getElementById('url-input') as HTMLInputElement | null;
        input?.focus();
        input?.select();
      } else if ((e.ctrlKey && e.key.toLowerCase() === 'r') || e.key === 'F5') {
        e.preventDefault();
        reload();
      } else if (e.key === 'F12') {
        e.preventDefault();
        toggleDevTools();
      } else if (e.ctrlKey && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomIn();
      } else if (e.ctrlKey && e.key === '-') {
        e.preventDefault();
        zoomOut();
      } else if (e.ctrlKey && e.key === '0') {
        e.preventDefault();
        zoomReset();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTabId, createTab, createPrivateTab, closeTab, restoreClosedTab, reload, zoomIn, zoomOut, zoomReset, toggleDevTools]);

  const openAccountSettings = () => {
    setShowMenu(false);
    setShowVpnModal(false);
    setShowPrivacyDashboard(false);
    setSettingsSection('account');
    setShowSettings(true);
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100vh',
        overflow: 'hidden',
        ['--chrome-content-top' as string]: `${contentTopOffset}px`,
      }}
    >
      {/* Chrome Top Toolbar Frame */}
      <div className="app-shell">
        <TabBar
          tabs={tabs.length > 0 ? tabs : [{ id: 'tab-1', url: 'speeddial', title: 'New Tab', favicon: '', status: 'active', isLoading: false, canGoBack: false, canGoForward: false, isPrivate: false }]}
          activeTabId={activeTabId || 'tab-1'}
          onSwitchTab={switchTab}
          onCloseTab={closeTab}
          onNewTab={() => createTab()}
          onNewPrivateTab={() => createPrivateTab()}
        />

        <div className="toolbar-row">
          <AddressBar
            url={activeTab?.url ?? ''}
            isLoading={activeTab?.isLoading ?? false}
            canGoBack={activeTab?.canGoBack ?? false}
            canGoForward={activeTab?.canGoForward ?? false}
            activeTabId={activeTabId}
            isPrivate={activeTab?.isPrivate}
            adBlockStats={adBlockStats}
            vpnStatus={vpnStatus}
            authStatus={authStatus}
            downloads={downloads}
            onNavigate={navigateTo}
            onBack={goBack}
            onForward={goForward}
            onReload={reload}
            onStop={stopLoading}
            onHome={() => createTab('speeddial')}
            onToggleVpnModal={() => {
              setShowMenu(false);
              setShowPrivacyDashboard(false);
              setShowVpnModal((prev) => !prev);
            }}
            onOpenAccountSettings={openAccountSettings}
            onMenuClick={() => {
              setShowVpnModal(false);
              setShowPrivacyDashboard(false);
              setShowMenu((prev) => !prev);
            }}
            onAdBlockClick={async () => {
              setShowVpnModal(false);
              setShowMenu(false);
              try {
                const domain = activeTab?.url && activeTab.url.startsWith('http') ? new URL(activeTab.url).hostname : 'current-site';
                const st = await getSitePrivacyStats(domain);
                setCurrentSiteStats(st);
              } catch {}
              setShowPrivacyDashboard(true);
            }}
            onAiClick={() => setShowAiPanel((prev) => !prev)}
            onFindClick={() => setShowFindBar((prev) => !prev)}
            onDevToolsClick={toggleDevTools}
            onOpenDefaultBrowser={(targetUrl) => {
              void openExternalAuth(targetUrl);
            }}
          />
        </div>

        <BookmarksBar onNavigate={navigateTo} />

        {isGoogleAuthRejected && activeTab?.url && (
          <GoogleAuthNotice
            url={activeTab.url}
            onOpenInDefaultBrowser={(targetUrl) => {
              void openExternalAuth(targetUrl);
            }}
            onDismiss={() => {
              if (activeTab?.url) {
                setDismissedAuthUrls((prev) => new Set(prev).add(activeTab.url));
              }
            }}
          />
        )}
      </div>

      {/* Interactive Permission Request Prompt */}
      {permissionPrompt && (
        <PermissionPrompt
          prompt={permissionPrompt}
          onRespond={respondPermission}
        />
      )}

      {/* Chrome Dropdown Menu (3-dot ⋮) */}
      <BrowserMenu
        isOpen={showMenu}
        onClose={() => setShowMenu(false)}
        onNewTab={() => {
          createTab();
          setShowMenu(false);
        }}
        onNewPrivateTab={() => {
          createPrivateTab();
          setShowMenu(false);
        }}
        onSettings={() => {
          setShowMenu(false);
          setSettingsSection('general');
          setShowSettings(true);
        }}
        onFindInPage={() => {
          setShowMenu(false);
          setShowFindBar(true);
        }}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onZoomReset={zoomReset}
        zoomLevel={settings.zoomLevel}
      />

      {/* Active Search Page (`muthu://search?q=...`) */}
      {isSearchTab && (
        <AiSearchPage
          query={parsedSearch.query}
          searchState={activeTabSearchState}
          onSearchSubmit={(nextQuery) => navigateTo(`muthu://search?q=${encodeURIComponent(nextQuery)}`)}
          onRetry={() => {
            if (parsedSearch.query) {
              void executeSearch(parsedSearch.query, activeTabId || undefined);
            }
          }}
          onNavigate={navigateTo}
        />
      )}

      {/* Main Viewport Fallback for standalone web preview mode */}
      {!isSearchTab && !isElectronShell && (
        isSpeedDial ? (
          <ChromeNewTabPage onNavigate={navigateTo} />
        ) : (
          <WebPreviewCard url={activeTab!.url} title={activeTab!.title} onNavigate={navigateTo} />
        )
      )}

      {/* Find in Page Overlay */}
      {showFindBar && (
        <FindBar
          matchInfo={findMatchInfo}
          onFind={findInPage}
          onClose={() => {
            findStop('clearSelection');
            setShowFindBar(false);
          }}
        />
      )}

      {/* Per-Site Privacy Dashboard */}
      {showPrivacyDashboard && (
        <PrivacyDashboard
          stats={currentSiteStats || {
            domain: activeTab?.url && activeTab.url.startsWith('http') ? new URL(activeTab.url).hostname : 'current-site',
            adsBlocked: adBlockStats.totalBlocked,
            trackersBlocked: 0,
            thirdPartyBlocked: 0,
            cookiesBlocked: 0,
            shieldEnabled: true,
          }}
          url={activeTab?.url || ''}
          onToggleShield={toggleSiteShield}
          onClose={() => setShowPrivacyDashboard(false)}
        />
      )}

      {/* Network Privacy / WireGuard & Proxy Modal */}
      {showVpnModal && vpnStatus && (
        <VpnModal
          status={vpnStatus}
          profiles={vpnProfiles}
          activeProfileId={activeVpnProfileId}
          onSelectProfileFile={vpnSelectProfile}
          onSetActiveProfile={vpnSetActiveProfile}
          onRemoveProfile={vpnRemoveProfile}
          onEnable={vpnEnable}
          onDisable={vpnDisable}
          onEnableProxy={proxyEnable}
          onDisableProxy={proxyDisable}
          onClose={() => setShowVpnModal(false)}
        />
      )}

      {/* AI Assistant Side Panel */}
      <AiSidePanel
        pageTitle={activeTab?.title || 'Current Page'}
        pageUrl={activeTab?.url || ''}
        isOpen={showAiPanel}
        onClose={() => setShowAiPanel(false)}
        onSummarize={aiSummarizePage}
        onAskQuestion={aiAskQuestion}
        onExtractPoints={aiExtractPoints}
      />

      {/* Full Settings Page */}
      {showSettings && (
        <SettingsPage
          settings={settings}
          initialSection={settingsSection}
          authStatus={authStatus}
          onAuthSignIn={authSignIn}
          onAuthRefresh={authRefresh}
          onAuthSignOut={authSignOut}
          onSettingChange={updateSetting}
          onClearBrowsingData={clearBrowsingData}
          onClose={() => setShowSettings(false)}
          appVersion="1.0.0"
        />
      )}
    </div>
  );
};

export default App;
