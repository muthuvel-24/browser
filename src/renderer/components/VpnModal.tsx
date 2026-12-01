import React, { useState } from 'react';
import type { VpnStatus, VpnRegion, ProxyProtocol } from '../../main/types';
import './VpnModal.css';

interface VpnModalProps {
  status: VpnStatus;
  onEnable: (region: VpnRegion) => void;
  onDisable: () => void;
  onEnableProxy?: (config: { protocol: ProxyProtocol; host: string; port: number; region?: VpnRegion }) => Promise<VpnStatus | undefined>;
  onDisableProxy?: () => Promise<VpnStatus | undefined>;
  onClose: () => void;
}

const LOCATIONS: Array<{ id: VpnRegion; label: string; city: string }> = [
  { id: 'US', label: 'United States', city: 'New York (Requires WireGuard profile)' },
  { id: 'EU', label: 'Europe', city: 'Frankfurt (Requires WireGuard profile)' },
  { id: 'Asia', label: 'Asia-Pacific', city: 'Singapore (Requires WireGuard profile)' },
];

function getStatusBadgeText(status: VpnStatus): { text: string; active: boolean } {
  if (status.state === 'connecting') return { text: 'VERIFYING...', active: false };
  if (status.state === 'error') return { text: 'ERROR / FAIL-CLOSED', active: false };
  if (status.enabled && status.state === 'connected' && status.verified !== false) {
    if (status.mode === 'https-proxy') return { text: 'HTTPS PROXY CONNECTED', active: true };
    if (status.mode === 'http-proxy') return { text: 'HTTP PROXY CONNECTED', active: true };
    if (status.mode === 'socks5-proxy') return { text: 'SOCKS5 LISTENER CONNECTED', active: true };
    return { text: 'VPN TUNNEL CONNECTED', active: true };
  }
  return { text: 'DISCONNECTED', active: false };
}

export const VpnModal: React.FC<VpnModalProps> = ({
  status,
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
  const [ipData, setIpData] = useState<{ ip: string; status: string; encrypted: boolean } | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);

  const badge = getStatusBadgeText(status);
  const isVpnActive = (status.mode === 'wireguard-vpn' || status.mode === 'openvpn-vpn') && status.state === 'connected';
  const isProxyActive = status.mode === 'http-proxy' || status.mode === 'https-proxy' || status.mode === 'socks5-proxy';

  const handleToggleVpn = () => {
    if (isVpnActive || status.enabled) {
      onDisable();
      setIpData(null);
    } else {
      onEnable(selectedRegion);
      setIpData(null);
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
      <div className="vpn-modal-card" onClick={(e) => e.stopPropagation()}>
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
            Native VPN Tunnel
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
                <div className="vpn-toggle-label">WireGuard Kernel Tunnel</div>
                <div className="vpn-toggle-sub">Requires local WireGuard installation and signed .conf profile</div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={isVpnActive}
                  onChange={handleToggleVpn}
                />
                <span className="slider"></span>
              </label>
            </div>

            <div className="vpn-field-group">
              <label className="vpn-field-label">Tunnel Profile Region</label>
              <select
                className="vpn-select"
                value={selectedRegion}
                onChange={(e) => {
                  const newRegion = e.target.value as VpnRegion;
                  setSelectedRegion(newRegion);
                  if (isVpnActive) onEnable(newRegion);
                }}
              >
                {LOCATIONS.map((loc) => (
                  <option key={loc.id} value={loc.id}>
                    {loc.label} — {loc.city}
                  </option>
                ))}
              </select>
            </div>

            <div className="vpn-endpoint-info">
              <div className="vpn-endpoint-row">
                <span>Mode:</span>
                <strong>{status.mode || 'direct'}</strong>
              </div>
              <div className="vpn-endpoint-row">
                <span>Endpoint:</span>
                <strong>{status.endpoint}</strong>
              </div>
              <div className="vpn-endpoint-row">
                <span>WebRTC IP Policy:</span>
                <strong>disable_non_proxied_udp</strong>
              </div>
            </div>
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
              HTTP, HTTPS, and local SOCKS5 proxies route browser sessions through your configured
              listener with fail-closed rules (no silent direct fallback). A local SOCKS5 listener is
              not a commercial VPN service and requires an active proxy endpoint.
            </p>
          </div>
        )}

        {status.message && (
          <div className="vpn-proxy-note" style={{ marginTop: '10px', color: status.state === 'error' ? '#f28b82' : '#8ab4f8' }}>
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
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default VpnModal;
