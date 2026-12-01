/**
 * Muthu Browser — Root App Component (Google Chrome Desktop Dark Mode UI Replica)
 *
 * Pixel-Perfect Google Chrome Architecture:
 * - Chrome Dark Mode Tab Strip with trapezoidal active/inactive tabs & window controls
 * - Omnibox toolbar with Back, Forward, Reload, Home, pill input, voice search, bookmark star
 * - Built-in AdBlocker shield counter & Chrome VPN control panel modal
 * - Horizontal bookmarks bar with favicons
 * - Chrome Dark Mode New Tab Page Component inside main viewport
 */

import React, { useState, useEffect } from 'react';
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

const App: React.FC = () => {
  const {
    tabs,
    activeTabId,
    vpnStatus,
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
    vpnEnable,
    vpnDisable,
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
    aiSearch,
    aiSummarizePage,
    aiExplainText,
    aiAskQuestion,
    aiExtractPoints,
    runBenchmark,
    openExternalAuth,
  } = useIpc();

  const [showFindBar, setShowFindBar] = useState(false);
  const [showVpnModal, setShowVpnModal] = useState(false);
  const [showMenu, setShowMenu] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [showPrivacyDashboard, setShowPrivacyDashboard] = useState(false);
  const [currentSiteStats, setCurrentSiteStats] = useState<any>(null);
  const [searchData, setSearchData] = useState<any>(null);
  const [dismissedAuthUrls, setDismissedAuthUrls] = useState<Set<string>>(new Set());

  // Find active tab
  const activeTab = tabs.find((t) => t.id === activeTabId);

  // Electron owns page content via WebContentsView — never iframe remote sites there
  // (iframes hit CSP frame-ancestors on sites like chatgpt.com).
  const isElectronShell = typeof window !== 'undefined' && Boolean(window.muthuAPI);

  // Check if active tab is speeddial/newtab page
  const isSpeedDial = !activeTab || !activeTab.url || activeTab.url === 'speeddial' || activeTab.url === 'about:blank';

  // Detect whether Google embedded authentication was rejected on the current tab
  const isGoogleAuthRejected = Boolean(
    activeTab?.url &&
    isGoogleSignInRejectionUrl(activeTab.url, activeTab.title) &&
    !dismissedAuthUrls.has(activeTab.url)
  );

  // Expand toolbar height when VPN modal, menu, or Settings opens, restore to 110px on close
  useEffect(() => {
    if (window.muthuAPI?.setToolbarHeight) {
      if (showSettings) {
        window.muthuAPI.setToolbarHeight(window.innerHeight || 800);
      } else if (showVpnModal) {
        window.muthuAPI.setToolbarHeight(500);
      } else if (showPrivacyDashboard) {
        window.muthuAPI.setToolbarHeight(450);
      } else if (showMenu) {
        window.muthuAPI.setToolbarHeight(360);
      } else if (permissionPrompt) {
        window.muthuAPI.setToolbarHeight(260);
      } else if (isGoogleAuthRejected) {
        window.muthuAPI.setToolbarHeight(154);
      } else {
        window.muthuAPI.setToolbarHeight(110);
      }
    }
  }, [showSettings, showVpnModal, showMenu, showPrivacyDashboard, permissionPrompt, isGoogleAuthRejected]);

  // ─── Global Keyboard Shortcuts ───────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Ctrl + T : New Tab
      if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        createTab();
      }
      // Ctrl + Shift + T : Reopen Closed Tab
      else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 't') {
        e.preventDefault();
        restoreClosedTab();
      }
      // Ctrl + Shift + N : New Private Tab
      else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        createPrivateTab();
      }
      // Ctrl + W : Close Active Tab
      else if (e.ctrlKey && e.key.toLowerCase() === 'w') {
        e.preventDefault();
        if (activeTabId) closeTab(activeTabId);
      }
      // Ctrl + F : Find in Page
      else if (e.ctrlKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setShowFindBar((prev) => !prev);
      }
      // Ctrl + L : Focus Address Bar
      else if (e.ctrlKey && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        const input = document.getElementById('url-input') as HTMLInputElement | null;
        input?.focus();
        input?.select();
      }
      // Ctrl + R / F5 : Reload
      else if ((e.ctrlKey && e.key.toLowerCase() === 'r') || e.key === 'F5') {
        e.preventDefault();
        reload();
      }
      // F12 : DevTools
      else if (e.key === 'F12') {
        e.preventDefault();
        toggleDevTools();
      }
      // Ctrl + Plus : Zoom In
      else if (e.ctrlKey && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomIn();
      }
      // Ctrl + Minus : Zoom Out
      else if (e.ctrlKey && e.key === '-') {
        e.preventDefault();
        zoomOut();
      }
      // Ctrl + 0 : Zoom Reset
      else if (e.ctrlKey && e.key === '0') {
        e.preventDefault();
        zoomReset();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeTabId, createTab, createPrivateTab, closeTab, restoreClosedTab, reload, zoomIn, zoomOut, zoomReset, toggleDevTools]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100vh', overflow: 'hidden' }}>
      {/* Chrome Top Toolbar Frame */}
      <div className="app-shell">
        {/* ── 1. Chrome Tab Strip ── */}
        <TabBar
          tabs={tabs.length > 0 ? tabs : [{ id: 'tab-1', url: 'speeddial', title: 'New Tab', favicon: '', status: 'active', isLoading: false, canGoBack: false, canGoForward: false, isPrivate: false }]}
          activeTabId={activeTabId || 'tab-1'}
          onSwitchTab={switchTab}
          onCloseTab={closeTab}
          onNewTab={() => createTab()}
          onNewPrivateTab={() => createPrivateTab()}
        />

        {/* ── 2. Chrome Omnibox & Navigation Row ── */}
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

        {/* ── 3. Chrome Horizontal Bookmarks Bar ── */}
        <BookmarksBar onNavigate={navigateTo} />

        {/* ── 4. Trusted Google Sign-In Assistance Notice ── */}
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

      {/* ── Interactive Permission Request Prompt ── */}
      {permissionPrompt && (
        <PermissionPrompt
          prompt={permissionPrompt}
          onRespond={respondPermission}
        />
      )}

      {/* ── 4. Chrome Dropdown Menu (3-dot ⋮) ── */}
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

      {/* ── 5. Main Viewport ──
          Electron: empty (WebContentsView paints below the 110px toolbar).
          Standalone Vite/Chrome: New Tab page or proxied iframe viewport. */}
      {isElectronShell ? null : isSpeedDial ? (
        <ChromeNewTabPage onNavigate={navigateTo} />
      ) : (
        <WebPreviewCard url={activeTab!.url} title={activeTab!.title} onNavigate={navigateTo} />
      )}

      {/* ── 6. Find in Page Overlay ── */}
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

      {/* ── 7. Per-Site Privacy Dashboard ── */}
      {showPrivacyDashboard && (
        <PrivacyDashboard
          stats={currentSiteStats || {
            domain: activeTab?.url ? new URL(activeTab.url.startsWith('http') ? activeTab.url : 'https://example.com').hostname : 'current-site',
            adsBlocked: adBlockStats.totalBlocked,
            trackersBlocked: 0,
            thirdPartyBlocked: 0,
            cookiesBlocked: 0,
            shieldEnabled: true
          }}
          url={activeTab?.url || ''}
          onToggleShield={toggleSiteShield}
          onClose={() => setShowPrivacyDashboard(false)}
        />
      )}

      {/* ── 8. Chrome VPN / WireGuard & Proxy Control Panel Modal ── */}
      {showVpnModal && vpnStatus && (
        <VpnModal
          status={vpnStatus}
          onEnable={vpnEnable}
          onDisable={vpnDisable}
          onEnableProxy={proxyEnable}
          onDisableProxy={proxyDisable}
          onClose={() => setShowVpnModal(false)}
        />
      )}

      {/* ── 9. AI Assistant Side Panel ── */}
      <AiSidePanel
        pageTitle={activeTab?.title || 'Current Page'}
        pageUrl={activeTab?.url || ''}
        isOpen={showAiPanel}
        onClose={() => setShowAiPanel(false)}
        onSummarize={aiSummarizePage}
        onAskQuestion={aiAskQuestion}
        onExtractPoints={aiExtractPoints}
      />

      {/* ── 10. Full Personalize Settings Page ── */}
      {showSettings && (
        <SettingsPage
          settings={settings}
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
