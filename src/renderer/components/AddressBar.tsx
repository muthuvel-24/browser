/**
 * Muthu Browser — Chrome Desktop Dark Mode Omnibox Component
 */

import React, { useState, useEffect, useRef } from 'react';
import type { AdBlockStats, VpnStatus, DownloadItemInfo } from '../../main/types';
import type { OAuthStatusSummary } from '../../main/google-oauth-service';
import { isGoogleAuthUrl, isGoogleSignInRejectionUrl } from '../../shared/auth-utils';
import DownloadManager from './DownloadManager';
import './AddressBar.css';

interface AddressBarProps {
  url: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  activeTabId: string | null;
  isPrivate?: boolean;
  adBlockStats?: AdBlockStats;
  vpnStatus?: VpnStatus;
  authStatus?: OAuthStatusSummary;
  downloads?: DownloadItemInfo[];
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onHome: () => void;
  onToggleVpnModal: () => void;
  onOpenAccountSettings?: () => void;
  onMenuClick?: () => void;
  onAdBlockClick?: () => void;
  onAiClick?: () => void;
  onFindClick?: () => void;
  onDevToolsClick?: () => void;
  onOpenDefaultBrowser?: (url: string) => void;
}

function isSecure(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function getDisplayUrl(url: string): string {
  if (!url || url === 'about:blank' || url === 'speeddial') return '';
  if (url.toLowerCase().startsWith('muthu://search')) {
    try {
      const parsed = new URL(url);
      const q = parsed.searchParams.get('q');
      return q ? q : url;
    } catch {
      return url;
    }
  }
  return url;
}

const AddressBar: React.FC<AddressBarProps> = ({
  url,
  isLoading,
  canGoBack,
  canGoForward,
  activeTabId,
  isPrivate,
  adBlockStats,
  vpnStatus,
  authStatus,
  downloads = [],
  onNavigate,
  onBack,
  onForward,
  onReload,
  onStop,
  onHome,
  onToggleVpnModal,
  onOpenAccountSettings,
  onMenuClick,
  onAdBlockClick,
  onAiClick,
  onFindClick,
  onDevToolsClick,
  onOpenDefaultBrowser,
}) => {
  const isGoogleAuth = isGoogleAuthUrl(url);
  const isGoogleRejected = isGoogleSignInRejectionUrl(url);
  const [inputValue, setInputValue] = useState(getDisplayUrl(url));
  const [isFocused, setIsFocused] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<string | null>(null);
  const [isStarred, setIsStarred] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isFocused && !pendingTarget) {
      setInputValue(getDisplayUrl(url));
    }
  }, [url, isFocused, pendingTarget]);

  useEffect(() => {
    setPendingTarget(null);
    setIsFocused(false);
    setInputValue(getDisplayUrl(url));
  }, [activeTabId, url]);

  const triggerNavigation = () => {
    const target = inputValue.trim();
    if (target) {
      setPendingTarget(target);
      onNavigate(target);
      inputRef.current?.blur();
      window.muthuAPI?.focusContent();
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    triggerNavigation();
  };

  const handleFocus = () => {
    setIsFocused(true);
    window.muthuAPI?.focusToolbar();
    setTimeout(() => inputRef.current?.select(), 10);
  };

  const handleBlur = () => {
    setIsFocused(false);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      triggerNavigation();
    } else if (e.key === 'Escape') {
      setInputValue(getDisplayUrl(url));
      inputRef.current?.blur();
      window.muthuAPI?.focusContent();
    }
  };

  const secure = isSecure(url);

  const isVerifiedConnected = Boolean(vpnStatus?.enabled && vpnStatus.state === 'connected' && vpnStatus.verified !== false);
  const getNetworkBadgeLabel = () => {
    if (!vpnStatus || (!vpnStatus.enabled && vpnStatus.state === 'disconnected')) return 'Network: Direct';
    if (vpnStatus.state === 'error') return 'Proxy/VPN: Error';
    if (vpnStatus.state === 'connecting') return 'Verifying...';
    if (vpnStatus.state === 'disconnecting') return 'Disconnecting...';
    if (vpnStatus.mode === 'https-proxy') return 'HTTPS Proxy';
    if (vpnStatus.mode === 'http-proxy') return 'HTTP Proxy';
    if (vpnStatus.mode === 'socks5-proxy') return 'SOCKS5 Proxy';
    if ((vpnStatus.mode === 'wireguard-vpn' || vpnStatus.mode === 'openvpn-vpn') && isVerifiedConnected) {
      return `VPN: ${vpnStatus.region}`;
    }
    return 'Network: Direct';
  };

  return (
    <div className={`address-bar ${isPrivate ? 'address-bar--private' : ''}`} id="address-bar">
      {/* Navigation Buttons */}
      <div className="nav-buttons">
        <button
          className="nav-btn"
          onClick={onBack}
          disabled={!canGoBack}
          title="Click to go back (Alt+Left Arrow)"
          id="nav-back"
        >
          ←
        </button>
        <button
          className="nav-btn"
          onClick={onForward}
          disabled={!canGoForward}
          title="Click to go forward (Alt+Right Arrow)"
          id="nav-forward"
        >
          →
        </button>
        <button
          className="nav-btn"
          onClick={isLoading ? onStop : onReload}
          title={isLoading ? 'Stop loading' : 'Reload page (Ctrl+R / F5)'}
          id="nav-reload"
        >
          {isLoading ? '✕' : '↻'}
        </button>
        <button
          className="nav-btn"
          onClick={onHome}
          title="Open New Tab Home Page"
          id="nav-home"
        >
          🏠
        </button>
      </div>

      {/* Chrome Pill Omnibox Form */}
      <form className="url-form" onSubmit={handleSubmit}>
        <div className={`url-input-wrapper ${isFocused ? 'url-input-wrapper--focused' : ''} ${isPrivate ? 'url-input-wrapper--private' : ''}`}>
          {/* SSL / Site Info Icon */}
          <span className={`ssl-indicator ${secure ? 'ssl-indicator--secure' : 'ssl-indicator--insecure'}`}>
            {isPrivate ? '🕶️' : secure ? '🔒' : '🔓'}
          </span>

          <input
            ref={inputRef}
            type="text"
            className="url-input"
            value={inputValue}
            onChange={(e) => setInputValue(e.target.value)}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onKeyDown={handleKeyDown}
            placeholder={isPrivate ? "Search Google or type a URL (Incognito)" : "Search Google or type a URL"}
            spellCheck={false}
            autoComplete="off"
            id="url-input"
          />

          {/* Action Chip: Prompt when on Google Accounts / Sign-In / Rejection */}
          {isGoogleAuth && (
            <button
              type="button"
              className={`url-handoff-chip ${isGoogleRejected ? 'url-handoff-chip--rejected' : ''}`}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenDefaultBrowser?.(url);
              }}
              title="Open Google Sign-In in your system default browser (RFC 8252)"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '5px' }}>
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
                <polyline points="15 3 21 3 21 9"></polyline>
                <line x1="10" y1="14" x2="21" y2="3"></line>
              </svg>
              Open in Default Browser
            </button>
          )}

          {/* Inner Omnibox Icons (Voice Mic & Star) */}
          <div className="url-actions">
            <button
              type="button"
              className="url-action-btn"
              title="Search by voice"
              onClick={() => {
                const q = prompt('Voice Search:');
                if (q) onNavigate(q);
              }}
            >
              🎙️
            </button>
            <button
              type="button"
              className={`url-action-btn ${isStarred ? 'url-action-btn--starred' : ''}`}
              title="Bookmark this tab"
              onClick={() => setIsStarred((prev) => !prev)}
            >
              {isStarred ? '★' : '☆'}
            </button>
            <button
              type="submit"
              className="url-action-btn url-action-btn--submit"
              title="Search or Go"
            >
              🔍
            </button>
          </div>
        </div>

        {/* Loading Progress Bar */}
        {isLoading && <div className="loading-bar" />}
      </form>

      {/* Chrome Action Toolbar (AdBlocker, VPN, Extensions, Profile, Menu) */}
      <div className="toolbar-actions">
        {/* Ad Blocker Shield Button */}
        <button
          className="url-action-btn"
          title={`Ad Blocker: ${adBlockStats?.totalBlocked ?? 0} ads & trackers blocked`}
          onClick={onAdBlockClick}
        >
          🛡️
          {adBlockStats && adBlockStats.totalBlocked > 0 && (
            <span className="action-badge">{adBlockStats.totalBlocked}</span>
          )}
        </button>

        {/* Network Privacy / Proxy / VPN Control Button */}
        <button
          className={`vpn-toolbar-pill ${isVerifiedConnected ? 'vpn-toolbar-pill--active' : ''}`}
          title={`Network Mode: ${vpnStatus?.mode || 'direct'} (${vpnStatus?.endpoint || 'Direct connection'})`}
          onClick={onToggleVpnModal}
          id="btn-vpn-toolbar"
        >
          <span className="vpn-pill-icon">{isVerifiedConnected ? '⚡' : vpnStatus?.state === 'error' ? '⚠️' : '🛡️'}</span>
          <span className="vpn-pill-text">
            {getNetworkBadgeLabel()}
          </span>
          <span className={`vpn-pill-indicator ${isVerifiedConnected ? 'vpn-pill-indicator--on' : ''}`} />
        </button>

        {/* AI Assistant Button */}
        {onAiClick && (
          <button
            className="url-action-btn"
            title="Open AI Browser Assistant (Summarize, Q&A, Extract)"
            onClick={onAiClick}
            style={{ color: '#8ab4f8', fontWeight: 'bold' }}
          >
            ✨ AI
          </button>
        )}

        {/* Downloads */}
        <DownloadManager downloads={downloads} />

        {/* Find in Page */}
        {onFindClick && (
          <button className="url-action-btn" onClick={onFindClick} title="Find in page (Ctrl+F)">
            📄
          </button>
        )}

        {/* DevTools */}
        {onDevToolsClick && (
          <button className="url-action-btn" onClick={onDevToolsClick} title="Developer Tools (F12)">
            🛠️
          </button>
        )}

        {/* Profile / Google Account Button */}
        <button
          className="url-action-btn"
          id="btn-account-profile"
          onClick={onOpenAccountSettings}
          title={
            authStatus?.authenticated
              ? `Signed in to Muthu Browser: ${authStatus.account?.email || authStatus.account?.name || 'Google Account'} (Desktop OAuth)`
              : authStatus?.needsReauth
              ? 'Google Account session expired — click to re-authenticate'
              : 'Google Account (Desktop OAuth Settings)'
          }
          style={
            authStatus?.authenticated
              ? {
                  background: '#1e3a5f',
                  color: '#8ab4f8',
                  fontWeight: 700,
                  borderRadius: '50%',
                  border: '1px solid #8ab4f8',
                }
              : authStatus?.needsReauth
              ? { color: '#fdd663', fontWeight: 700 }
              : undefined
          }
        >
          {authStatus?.authenticated
            ? (authStatus.account?.name?.[0] || authStatus.account?.email?.[0] || 'G').toUpperCase()
            : '👤'}
        </button>

        {/* 3-Dot Chrome Settings Menu */}
        <button
          className="url-action-btn"
          title="Customize and control Google Chrome"
          onClick={onMenuClick}
          id="btn-browser-menu"
        >
          ⋮
        </button>
      </div>
    </div>
  );
};

export default AddressBar;
