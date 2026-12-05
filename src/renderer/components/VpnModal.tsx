import React, { useState } from 'react';
import type { VpnStatus, VpnRegion, ProxyProtocol, VpnProfileSummary } from '../../main/types';
import './VpnModal.css';

interface VpnModalProps {
  status: VpnStatus;
  profiles?: VpnProfileSummary[];
  activeProfileId?: string | null;
  onSelectProfileFile?: () => Promise<{
    canceled: boolean;
    error?: string;
    activeSwitchBlocked?: boolean;
    message?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
  }>;
  onSetActiveProfile?: (profileId: string) => Promise<{
    ok?: boolean;
    error?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
  } | void>;
  onRemoveProfile?: (profileId: string) => Promise<{
    ok?: boolean;
    error?: string;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
  } | void>;
  onEnable: (arg?: VpnRegion | { region?: VpnRegion; profileId?: string }) => Promise<VpnStatus | undefined> | void;
  onDisable: () => void;
  onEnableProxy?: (config: { protocol: ProxyProtocol; host: string; port: number; region?: VpnRegion }) => Promise<VpnStatus | undefined>;
  onDisableProxy?: () => Promise<VpnStatus | undefined>;
  onClose: () => void;
}

const LOCATIONS: Array<{ id: VpnRegion; label: string }> = [
  { id: 'US', label: 'United States' },
  { id: 'EU', label: 'Europe' },
  { id: 'Asia', label: 'Asia-Pacific' },
];

function getStatusBadgeText(status: VpnStatus): { text: string; active: boolean } {
  if (status.state === 'connecting') return { text: 'VERIFYING...', active: false };
  if (status.state === 'disconnecting') return { text: 'DISCONNECTING...', active: false };
  if (status.state === 'error') return { text: 'ERROR / UNVERIFIED', active: false };
  if (status.enabled && status.state === 'connected' && status.verified !== false) {
    if (status.mode === 'https-proxy') return { text: 'HTTPS PROXY CONNECTED', active: true };
    if (status.mode === 'http-proxy') return { text: 'HTTP PROXY CONNECTED', active: true };
    if (status.mode === 'socks5-proxy') return { text: 'SOCKS5 LISTENER CONNECTED', active: true };
    return { text: 'WIREGUARD VPN VERIFIED', active: true };
  }
  return { text: 'DISCONNECTED', active: false };
}

export const VpnModal: React.FC<VpnModalProps> = ({
  status,
  profiles = [],
  activeProfileId = null,
  onSelectProfileFile,
  onSetActiveProfile,
  onRemoveProfile,
  onEnable,
  onDisable,
  onEnableProxy,
  onDisableProxy,
  onClose,
}) => {
  const [activeTab, setActiveTab] = useState<'tunnel' | 'proxy'>('tunnel');
  const [selectedRegion, setSelectedRegion] = useState<VpnRegion>(status.region || 'US');
  const [proxyHost, setProxyHost] = useState('127.0.0.1');
  const [proxyPort, setProxyPort] = useState('9050');
  const [proxyProto, setProxyProto] = useState<ProxyProtocol>('socks5');
  const [profileError, setProfileError] = useState<string | null>(null);
  const [isSelectingFile, setIsSelectingFile] = useState(false);
  const [ipData, setIpData] = useState<{
    ip: string;
    status: string;
    encrypted: boolean;
    proxyTransportEncrypted?: boolean;
    destinationTls?: boolean;
  } | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);

  const badge = getStatusBadgeText(status);
  const isVpnActive = Boolean(
    (status.mode === 'wireguard-vpn' || status.mode === 'openvpn-vpn') &&
    status.state === 'connected' &&
    status.verified
  );
  const isTunnelLocked = Boolean(
    isVpnActive ||
    status.state === 'connecting' ||
    status.state === 'disconnecting' ||
    status.serviceRunning ||
    status.serviceInstalled ||
    ((status.mode === 'wireguard-vpn' || status.mode === 'openvpn-vpn') && status.state === 'error')
  );
  const isProxyActive = status.mode === 'http-proxy' || status.mode === 'https-proxy' || status.mode === 'socks5-proxy';
  // Displayed profile strictly matches the active connected tunnel when locked
  const effectiveProfileId = isTunnelLocked && status.selectedProfile?.id
    ? status.selectedProfile.id
    : (activeProfileId || status.selectedProfile?.id);
  const selectedProfile =
    profiles.find((p) => p.id === effectiveProfileId) ||
    status.selectedProfile ||
    null;

  const handleToggleVpn = () => {
    setProfileError(null);
    if (isTunnelLocked || status.enabled) {
      onDisable();
      setIpData(null);
    } else {
      void onEnable({ region: selectedRegion, profileId: selectedProfile?.id });
      setIpData(null);
    }
  };

  const handleImportProfile = async () => {
    if (!onSelectProfileFile) return;
    setProfileError(null);
    setIsSelectingFile(true);
    try {
      const res = await onSelectProfileFile();
      if (res && !res.canceled) {
        if (res.error) setProfileError(res.error);
        else if (res.activeSwitchBlocked && res.message) setProfileError(res.message);
      }
    } finally {
      setIsSelectingFile(false);
    }
  };

  const handleProfileChange = async (nextId: string) => {
    if (!nextId || !onSetActiveProfile) return;
    setProfileError(null);
    if (isTunnelLocked) {
      setProfileError('Disconnect the active VPN tunnel before switching profiles.');
      return;
    }
    const res = await onSetActiveProfile(nextId);
    if (res && res.error) {
      setProfileError(res.error);
    }
  };

  const handleProfileRemove = async (profileId: string) => {
    if (!onRemoveProfile) return;
    setProfileError(null);
    const res = await onRemoveProfile(profileId);
    if (res && res.error) {
      setProfileError(res.error);
    }
  };

  const handleConnectProxy = async () => {
    const parsedPort = Number(proxyPort.trim());
    if (!onEnableProxy) return;
    setIpData(null);
    await onEnableProxy({
      protocol: proxyProto,
      host: proxyHost.trim(),
      port: parsedPort,
      region: selectedRegion,
    });
  };

  const handleDisableProxy = async () => {
    setIpData(null);
    if (onDisableProxy) {
      await onDisableProxy();
    } else {
      onDisable();
    }
  };

  const handleVerify = async () => {
    setIsVerifying(true);
    try {
      if (window.muthuAPI?.vpnCheckIp) {
        const result = await window.muthuAPI.vpnCheckIp();
        setIpData(result);
      } else {
        setIpData({
          ip: 'Unavailable',
          status: 'Managed Electron session IPC unavailable in browser preview',
          encrypted: false,
        });
      }
    } catch {
      setIpData({
        ip: status.enabled ? 'Proxy / Route Unreachable' : 'Check Failed',
        status: 'Unable to verify outbound IP via managed session',
        encrypted: false,
      });
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <div className="vpn-modal-overlay" onClick={onClose}>
      <div className="vpn-modal-card" onClick={(e) => e.stopPropagation()} style={{ width: '360px', maxHeight: 'calc(100vh - 110px)', overflowY: 'auto' }}>
        <div className="vpn-header">
          <div className="vpn-title">
            <span>🛡️ Network Privacy & Proxy Control</span>
          </div>
          <span className={`vpn-status-badge ${badge.active ? 'vpn-status-badge--connected' : 'vpn-status-badge--disconnected'}`}>
            {badge.text}
          </span>
        </div>

        {/* Mode Selector Tabs */}
        <div className="vpn-mode-tabs">
          <button
            className={`vpn-mode-tab ${activeTab === 'tunnel' ? 'vpn-mode-tab--active' : ''}`}
            onClick={() => setActiveTab('tunnel')}
          >
            Native WireGuard VPN
          </button>
          <button
            className={`vpn-mode-tab ${activeTab === 'proxy' ? 'vpn-mode-tab--active' : ''}`}
            onClick={() => setActiveTab('proxy')}
          >
            HTTP / HTTPS / SOCKS5 Proxy
          </button>
        </div>

        {activeTab === 'tunnel' ? (
          <>
            <div className="vpn-toggle-row">
              <div>
                <div className="vpn-toggle-label">WireGuard Tunnel</div>
                <div className="vpn-toggle-sub">
                  {selectedProfile
                    ? `Profile: ${selectedProfile.name} (${selectedProfile.endpointHost || 'endpoint configured'})`
                    : 'Select a valid WireGuard .conf profile to enable'}
                </div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={isVpnActive || status.serviceRunning === true}
                  onChange={handleToggleVpn}
                  disabled={(!selectedProfile && !isTunnelLocked) || status.state === 'connecting' || status.state === 'disconnecting'}
                />
                <span className="slider"></span>
              </label>
            </div>

            {isTunnelLocked && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '-6px' }}>
                <span className="vpn-proxy-note" style={{ color: '#fdd663', margin: 0 }}>
                  Disconnect the active tunnel before switching or removing profiles.
                </span>
                {(status.state === 'error' || status.serviceRunning || status.serviceInstalled) && (
                  <button
                    type="button"
                    className="vpn-verify-btn"
                    id="btn-vpn-force-disconnect"
                    onClick={handleToggleVpn}
                  >
                    Disconnect
                  </button>
                )}
              </div>
            )}

            {/* Profile Picker & List */}
            <div className="vpn-field-group">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="vpn-field-label">WireGuard Profile (.conf)</label>
                <button
                  type="button"
                  className="vpn-verify-btn"
                  id="btn-vpn-import-profile"
                  onClick={handleImportProfile}
                  disabled={isSelectingFile}
                >
                  {isSelectingFile ? 'Selecting...' : '+ Import .conf'}
                </button>
              </div>

              {profiles.length > 0 ? (
                <div style={{ display: 'flex', gap: '6px', marginTop: '6px' }}>
                  <select
                    className="vpn-select"
                    id="select-vpn-profile"
                    style={{ flex: 1 }}
                    disabled={isTunnelLocked}
                    value={selectedProfile?.id || ''}
                    onChange={(e) => void handleProfileChange(e.target.value)}
                  >
                    {profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.endpointHost || 'peer'})
                      </option>
                    ))}
                  </select>
                  {selectedProfile && onRemoveProfile && (
                    <button
                      type="button"
                      className="vpn-verify-btn"
                      id="btn-vpn-remove-profile"
                      disabled={isTunnelLocked}
                      title={
                        isTunnelLocked
                          ? 'Disconnect the active VPN tunnel before removing this profile'
                          : 'Remove selected WireGuard profile'
                      }
                      onClick={() => void handleProfileRemove(selectedProfile.id)}
                    >
                      Remove
                    </button>
                  )}
                </div>
              ) : (
                <div className="vpn-proxy-note" style={{ marginTop: '4px' }}>
                  No WireGuard .conf profile imported yet. Private keys are stored locally with restrictive permissions and are never sent to remote servers or UI logs.
                </div>
              )}

              {profileError && (
                <div className="vpn-proxy-note" style={{ marginTop: '4px', color: '#f28b82' }}>
                  {profileError}
                </div>
              )}
            </div>

            <div className="vpn-field-group">
              <label className="vpn-field-label">Display Region Label</label>
              <select
                className="vpn-select"
                value={selectedRegion}
                onChange={(e) => setSelectedRegion(e.target.value as VpnRegion)}
              >
                {LOCATIONS.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Service & Handshake Breakdown */}
            <div className="vpn-endpoint-info">
              <div className="vpn-endpoint-row">
                <span>Service State:</span>
                <strong>{status.serviceState || 'not-installed'}</strong>
              </div>
              <div className="vpn-endpoint-row">
                <span>Peer Handshake:</span>
                <strong style={{ color: status.handshakeVerified ? '#81c995' : '#9aa0a6' }}>
                  {status.handshakeVerified ? 'Verified' : 'Unverified'}
                </strong>
              </div>
              <div className="vpn-endpoint-row">
                <span>Tunnel Egress:</span>
                <strong style={{ color: status.connectivityVerified ? '#81c995' : '#9aa0a6' }}>
                  {status.connectivityVerified ? 'Reachable' : 'Unverified'}
                </strong>
              </div>
              <div className="vpn-endpoint-row">
                <span>Endpoint:</span>
                <strong>{status.endpoint}</strong>
              </div>
            </div>

            {status.requiresElevation && (
              <div className="vpn-proxy-note" style={{ color: '#fdd663' }}>
                Administrator / UAC elevation is required on Windows to install or stop system WireGuard tunnel services.
              </div>
            )}
          </>
        ) : (
          <div className="vpn-custom-proxy-form">
            <div className="vpn-field-group">
              <label className="vpn-field-label">Proxy Protocol</label>
              <select
                className="vpn-select"
                value={proxyProto}
                onChange={(e) => setProxyProto(e.target.value as ProxyProtocol)}
              >
                <option value="socks5">Local SOCKS5 Listener (Unencrypted proxy hop — not a VPN)</option>
                <option value="https">HTTPS Proxy (TLS-encrypted proxy hop)</option>
                <option value="http">HTTP Proxy (Unencrypted proxy hop)</option>
              </select>
            </div>

            <div className="vpn-field-group">
              <label className="vpn-field-label">Proxy Host & Port</label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="text"
                  className="vpn-input"
                  placeholder="127.0.0.1"
                  value={proxyHost}
                  onChange={(e) => setProxyHost(e.target.value)}
                  style={{ flex: 1 }}
                />
                <input
                  type="text"
                  className="vpn-input"
                  placeholder="9050"
                  value={proxyPort}
                  onChange={(e) => setProxyPort(e.target.value)}
                  style={{ width: '80px' }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
              <button
                type="button"
                className="vpn-verify-btn"
                onClick={handleConnectProxy}
                disabled={status.state === 'connecting'}
              >
                {status.state === 'connecting' ? 'Verifying...' : 'Verify & Connect Proxy'}
              </button>
              {isProxyActive && (
                <button
                  type="button"
                  className="vpn-verify-btn"
                  onClick={handleDisableProxy}
                >
                  Disable Proxy (Direct)
                </button>
              )}
            </div>

            <p className="vpn-proxy-note">
              Requires HTTP 2xx JSON IP verification before showing connected. Fail-closed rules remain
              active if the proxy fails (no silent direct fallback). Destination HTTPS TLS is separate
              from proxy-hop encryption.
            </p>
          </div>
        )}

        {status.message && (
          <div className="vpn-proxy-note" style={{ marginTop: '4px', color: status.state === 'error' ? '#f28b82' : '#8ab4f8' }}>
            {status.message}
          </div>
        )}

        {/* Verification Section */}
        <div className="vpn-diagnostic-box">
          <div className="vpn-diagnostic-header">
            <span>Managed Session Diagnostic</span>
            <button
              className="vpn-verify-btn"
              onClick={handleVerify}
              disabled={isVerifying}
            >
              {isVerifying ? 'Testing...' : '🔍 Test Outbound IP'}
            </button>
          </div>

          {ipData && (
            <div className="vpn-diagnostic-results">
              <div className="vpn-result-row">
                <span>External IP:</span>
                <code>{ipData.ip}</code>
              </div>
              <div className="vpn-result-row">
                <span>Status:</span>
                <span>{ipData.status}</span>
              </div>
              {typeof ipData.proxyTransportEncrypted === 'boolean' && (
                <div className="vpn-result-row">
                  <span>Proxy Hop TLS:</span>
                  <span>{ipData.proxyTransportEncrypted ? 'Encrypted' : 'Unencrypted'}</span>
                </div>
              )}
              {typeof ipData.destinationTls === 'boolean' && (
                <div className="vpn-result-row">
                  <span>Destination TLS:</span>
                  <span>{ipData.destinationTls ? 'HTTPS' : 'HTTP'}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default VpnModal;
