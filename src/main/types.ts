/**
 * Muthu Browser — Core Type Definitions
 *
 * Shared interfaces used across the main process modules
 * (tab-manager, memory-manager, adblock-engine, proxy-manager).
 */

// ─── Tab Types ──────────────────────────────────────────────────

/** Lifecycle state of a browser tab */
export type TabStatus = 'active' | 'background' | 'sleeping' | 'discarded';

/** Status of a backend search executed for a tab (`muthu://search?q=...`) */
export type TabSearchStatus = 'idle' | 'loading' | 'success' | 'empty' | 'error';

/** Per-tab search state synchronized between main process and toolbar/search renderer */
export interface TabSearchState {
  tabId: string;
  requestId: number;
  query: string;
  status: TabSearchStatus;
  result: import('./search-client').AiSearchResult | null;
  errorMessage?: string;
}

/** Serializable tab state sent to the renderer */
export interface TabInfo {
  id: string;
  url: string;
  title: string;
  favicon: string;
  status: TabStatus;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isPrivate: boolean;
  searchState?: TabSearchState | null;
}

/** Internal tab record with process-level references */
export interface TabRecord {
  id: string;
  url: string;
  title: string;
  favicon: string;
  status: TabStatus;
  isLoading: boolean;
  isPrivate: boolean;
  /** Timestamp of last user interaction with this tab */
  lastActiveTime: number;
  /** Saved scroll position for restoration after discard */
  scrollPosition: { x: number; y: number };
  /** Navigation history entries (for discard/restore) */
  historyEntries: Array<{ url: string; title: string }>;
  /** Index into historyEntries of the current page */
  historyIndex: number;
  /** Per-tab search execution state for `muthu://search` tabs */
  searchState?: TabSearchState | null;
}

// ─── VPN / Proxy Types ──────────────────────────────────────────

/** Available VPN tunnel / proxy regions */
export type VpnRegion = 'US' | 'EU' | 'Asia';

/** Supported proxy transport protocols */
export type ProxyProtocol = 'http' | 'https' | 'socks5';

/** Explicit network routing classification */
export type NetworkMode =
  | 'direct'
  | 'http-proxy'
  | 'https-proxy'
  | 'socks5-proxy'
  | 'wireguard-vpn'
  | 'openvpn-vpn';

/** Connection state (never 'connected' unless verified through active session/tunnel) */
export type VpnConnectionState =
  | 'connected'
  | 'disconnected'
  | 'connecting'
  | 'disconnecting'
  | 'error';

/** WireGuard configuration profile metadata (secrets never exposed to renderer) */
export interface VpnProfileSummary {
  id: string;
  name: string;
  originalFileName: string;
  serviceBase: string;
  serviceName: string;
  endpointHost?: string;
  endpointPort?: number;
  address?: string;
  dns?: string[];
  createdAt: number;
  lastUsedAt?: number;
}

/** Underlying Windows service lifecycle state for native VPN tunnels */
export type VpnServiceState =
  | 'not-installed'
  | 'installed'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'unknown'
  | 'error';

/** Network privacy / proxy status sent to the renderer */
export interface VpnStatus {
  enabled: boolean;
  region: VpnRegion;
  state: VpnConnectionState;
  /** Explicit routing classification distinguishing direct, HTTP/HTTPS/SOCKS5 proxy, and VPN tunnels */
  mode?: NetworkMode;
  /** Active protocol if proxy or tunnel is enabled */
  protocol?: ProxyProtocol | 'wireguard' | 'openvpn';
  /** True ONLY after session proxy reachability or native VPN tunnel handshake+connectivity succeeds */
  verified?: boolean;
  /** True when the client-to-hop transport itself is encrypted (HTTPS proxy or VPN tunnel) */
  transportEncrypted?: boolean;
  /** Display-friendly endpoint address */
  endpoint: string;
  /** User-facing status or error explanation */
  message?: string;
  /** Selected WireGuard profile metadata (no private keys) */
  selectedProfile?: VpnProfileSummary | null;
  /** Underlying Windows tunnel service state */
  serviceState?: VpnServiceState;
  /** Whether the WireGuard tunnel service is currently installed */
  serviceInstalled?: boolean;
  /** Whether Windows SCM reports the tunnel service as RUNNING */
  serviceRunning?: boolean;
  /** Whether WireGuard reported an active peer handshake on the tunnel */
  handshakeVerified?: boolean;
  /** Whether outbound traffic/DNS/endpoint connectivity through the tunnel succeeded */
  connectivityVerified?: boolean;
  /** Latest WireGuard peer handshake unix epoch seconds if observed */
  lastHandshakeEpochSec?: number;
  /** True when Windows UAC / Administrator elevation is required to manage tunnel services */
  requiresElevation?: boolean;
}

/** Configurable proxy endpoint entry */
export interface ProxyEndpoint {
  region: VpnRegion;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  label: string;
}

// ─── Ad Blocker Types ───────────────────────────────────────────

/** Ad-block statistics */
export interface AdBlockStats {
  /** Total requests blocked since app launch */
  totalBlocked: number;
  /** Requests blocked in current session */
  sessionBlocked: number;
  /** Per-tab blocked count */
  perTab: Record<string, number>;
}

/** Memory manager statistics */
export interface MemoryStats {
  /** Number of tabs currently in sleeping state */
  sleepingTabs: number;
  /** Number of tabs currently discarded */
  discardedTabs: number;
  /** Total active (non-discarded) tabs */
  activeTabs: number;
  /** Total tabs count */
  totalTabs: number;
  /** Main browser process private working set (MB) */
  browserProcessMB: number;
  /** Backward-compatible alias for browserProcessMB */
  processMemoryMB: number;
  /** Sum of renderer tab processes memory (MB) */
  renderersMemoryMB: number;
  /** Total browser process tree memory (MB) */
  totalSuiteMemoryMB: number;
  /** Total system physical RAM (MB) */
  systemTotalMB: number;
  /** Available free system RAM (MB) */
  systemFreeMB: number;
  /** Real estimated memory saved by discarding inactive tabs (MB) */
  estimatedSavedMB: number;
  /** Current CPU usage percentage across the browser tree */
  cpuPercent: number;
  /** Current adaptive memory pressure level */
  pressureLevel: 'normal' | 'moderate' | 'high' | 'critical';
}

// ─── Download Types ─────────────────────────────────────────────

export interface DownloadItemInfo {
  id: string;
  filename: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  startTime: number;
}

// ─── Find in Page Types ─────────────────────────────────────────

export interface FindMatchInfo {
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

// ─── Window Layout Types ────────────────────────────────────────

export interface BrowserLayoutRequest {
  toolbarVisualHeight: number;
  contentTopOffset: number;
  coversContentViewport?: boolean;
}

export interface BrowserLayoutState {
  toolbarVisualHeight: number;
  contentTopOffset: number;
  coversContentViewport: boolean;
  windowWidth: number;
  windowHeight: number;
}

// ─── Settings Re-exports ─────────────────────────────────────────
export type {
  BrowserSettings,
  SearchEngine,
  StartupBehavior,
  ThemeMode,
  FontSize,
  ClearDataOptions,
  DownloadWarning,
} from './settings-types';

