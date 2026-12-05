/**
 * Muthu Browser — Real VPN & Native Tunnel Controller Architecture
 *
 * Implements an honest, technically verified network privacy architecture:
 * 1. Cleanly separates three distinct network modes:
 *    - VPN (WireGuard / OpenVPN native kernel tunnel interface)
 *    - PROXY (HTTP / HTTPS / SOCKS5 proxy routing)
 *    - DIRECT (Standard direct internet connection)
 * 2. Strict WireGuard profile validation, app-managed private key storage (0600),
 *    automatic secret redaction, and consistent `WireGuardTunnel$<serviceBase>` service lifecycle.
 * 3. Never reports `connected` merely because Windows SCM reports a service as RUNNING:
 *    independently verifies `serviceRunning`, WireGuard peer handshake (`wg show dump`),
 *    and outbound tunnel connectivity.
 * 4. Detects UAC / Administrator privilege requirements honestly without bypassing OS controls.
 */

import type { Session } from 'electron';
import { app } from 'electron';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { verifyProxyProbeResponse } from './proxy-manager';
import type {
  NetworkMode,
  VpnConnectionState,
  VpnProfileSummary,
  VpnRegion,
  VpnServiceState,
  VpnStatus,
} from './types';

export type NetworkRoutingMode = 'direct' | 'proxy' | 'vpn';
export type TunnelProtocol = 'wireguard' | 'openvpn';
export type VpnTunnelState = 'disconnected' | 'connecting' | 'connected' | 'disconnecting' | 'error';

export interface VpnTunnelConfig {
  protocol: TunnelProtocol;
  configPath?: string;
  interfaceName?: string;
  serviceBase?: string;
  serviceName?: string;
  endpoint?: string;
  location?: string;
  dnsServers?: string[];
  profileId?: string;
}

export interface ProxyConfig {
  protocol: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  label?: string;
}

export interface NetworkPrivacyStatus {
  mode: NetworkRoutingMode;
  networkMode: NetworkMode;
  state: VpnTunnelState;
  selectedLocation: string;
  verified: boolean;
  transportEncrypted: boolean;
  tunnelInfo: {
    protocol?: string;
    endpoint?: string;
    interfaceName?: string;
    serviceName?: string;
    serviceState?: VpnServiceState;
    bytesReceived?: number;
    bytesSent?: number;
    lastHandshake?: string;
    lastHandshakeEpochSec?: number;
    handshakeVerified?: boolean;
    connectivityVerified?: boolean;
    verified: boolean;
  };
  proxyInfo?: {
    protocol: string;
    host: string;
    port: number;
  };
  selectedProfile?: VpnProfileSummary | null;
  serviceState?: VpnServiceState;
  serviceInstalled?: boolean;
  serviceRunning?: boolean;
  handshakeVerified?: boolean;
  connectivityVerified?: boolean;
  lastHandshakeEpochSec?: number;
  requiresElevation?: boolean;
  message?: string;
}

export interface SetProxyOptions {
  verifyUrl?: string;
  proxyBypassRules?: string;
  probeTimeoutMs?: number;
}

export interface ParsedWireGuardConfig {
  address: string;
  dns: string[];
  publicKey: string;
  endpointHost: string;
  endpointPort: number;
  endpoint: string;
  allowedIps: string[];
  persistentKeepalive?: number;
  normalizedConfigText: string;
}

export interface ExecCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecCommandFn = (
  file: string,
  args: string[],
  timeoutMs?: number
) => Promise<ExecCommandResult>;

export type ConnectivityProbeFn = (timeoutMs?: number) => Promise<{ ok: boolean; detail?: string }>;
export type SpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export interface VpnControllerOptions {
  profilesDir?: string;
  execCommand?: ExecCommandFn;
  spawnProcess?: SpawnProcessFn;
  connectivityChecker?: ConnectivityProbeFn;
  additionalSearchPaths?: string[];
  handshakeTimeoutMs?: number;
  serviceTimeoutMs?: number;
  stopTimeoutMs?: number;
}

const DEFAULT_WIREGUARD_CANDIDATES = [
  'C:\\Program Files\\WireGuard\\wireguard.exe',
  'C:\\Program Files (x86)\\WireGuard\\wireguard.exe',
];

const DEFAULT_WG_CANDIDATES = [
  'C:\\Program Files\\WireGuard\\wg.exe',
  'C:\\Program Files (x86)\\WireGuard\\wg.exe',
];

const DEFAULT_OPENVPN_CANDIDATES = [
  'C:\\Program Files\\OpenVPN\\bin\\openvpn.exe',
  'C:\\Program Files (x86)\\OpenVPN\\bin\\openvpn.exe',
];

const MAX_CONFIG_BYTES = 64 * 1024;
const FORBIDDEN_WG_HOOK_KEYS = new Set(['preup', 'postup', 'predown', 'postdown']);
const BASE64_KEY_RE = /^[A-Za-z0-9+/]{42,43}=$/;

/**
 * Redact WireGuard private keys, preshared keys, and sensitive credential material from text/logs.
 */
export function redactSensitiveVpnText(text: string): string {
  if (!text) return '';
  return text
    .replace(
      /(PrivateKey|PresharedKey|Password|Secret|Token)\s*([:=])\s*([^\r\n\s]+)/gi,
      '$1$2[REDACTED]'
    )
    .replace(/([A-Za-z0-9+/]{42,43}=)/g, (match, _g, offset, full) => {
      const prefix = full.slice(Math.max(0, offset - 32), offset).toLowerCase();
      if (prefix.includes('publickey')) return match;
      return '[REDACTED_KEY]';
    });
}

function defaultExecCommand(
  file: string,
  args: string[],
  timeoutMs = 8000
): Promise<ExecCommandResult> {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const errText = typeof stderr === 'string' ? stderr : '';
        if (!err) {
          resolve({ code: 0, stdout: out, stderr: errText });
          return;
        }
        const numericCode =
          typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code)
            : 1;
        resolve({
          code: numericCode,
          stdout: out,
          stderr: errText || err.message || 'Command failed',
        });
      });
    } catch (err) {
      resolve({
        code: 1,
        stdout: '',
        stderr: err instanceof Error ? err.message : 'Failed to execute command',
      });
    }
  });
}

function findExecutableOnSystem(
  explicitCandidates: string[],
  exeName: string,
  extraPaths: string[] = []
): string | null {
  const checked = new Set<string>();
  const tryCandidate = (candidate: string): string | null => {
    if (!candidate || checked.has(candidate)) return null;
    checked.add(candidate);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // ignore missing path
    }
    return null;
  };

  for (const dir of extraPaths) {
    const found = tryCandidate(path.join(dir, exeName));
    if (found) return found;
  }

  for (const candidate of explicitCandidates) {
    const found = tryCandidate(candidate);
    if (found) return found;
  }

  const rawPath = process.env.PATH || '';
  for (const entry of rawPath.split(path.delimiter)) {
    const trimmed = entry.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    const found = tryCandidate(path.join(trimmed, exeName));
    if (found) return found;
  }

  return null;
}

function isValidCidrList(value: string): boolean {
  const items = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (items.length === 0) return false;
  return items.every((cidr) => {
    const parts = cidr.split('/');
    if (parts.length !== 2) return false;
    const [ipPart, prefixPart] = parts;
    const prefix = Number(prefixPart);
    if (!Number.isInteger(prefix) || prefix < 0) return false;
    if (/^(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)$/.test(ipPart)) {
      return prefix <= 32;
    }
    if (ipPart.includes(':') && prefix <= 128) {
      try {
        const parsed = new URL(`http://[${ipPart}]`);
        return parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']');
      } catch {
        return false;
      }
    }
    return false;
  });
}

function parseEndpointHostPort(raw: string): { host: string; port: number } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let host = '';
  let portStr = '';
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing === -1 || trimmed[closing + 1] !== ':') return null;
    host = trimmed.slice(1, closing);
    portStr = trimmed.slice(closing + 2);
    try {
      const parsed = new URL(`http://[${host}]`);
      if (!parsed.hostname.startsWith('[')) return null;
    } catch {
      return null;
    }
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon <= 0) return null;
    host = trimmed.slice(0, lastColon);
    portStr = trimmed.slice(lastColon + 1);
    if (!/^[a-zA-Z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.')) {
      return null;
    }
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function isElevationErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('access is denied') ||
    lower.includes('error 5') ||
    lower.includes('openservice failed 5') ||
    lower.includes('openscmanager failed 5') ||
    lower.includes('elevation') ||
    lower.includes('administrator') ||
    lower.includes('privilege')
  );
}

/**
 * Derive a deterministic, safe Windows WireGuard service base name (`WireGuardTunnel$<serviceBase>`).
 */
export function deriveWireGuardServiceBase(rawName: string, profileId: string): string {
  const slug = path
    .basename(rawName, path.extname(rawName))
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 12) || 'tunnel';
  const digest = crypto
    .createHash('sha256')
    .update(`${profileId}:${rawName}`)
    .digest('hex')
    .slice(0, 8);
  return `muthu-${slug}-${digest}`;
}

/**
 * Parse and strictly validate a WireGuard `.conf` profile before importing or running it.
 * Rejects command-execution hooks (PreUp/PostUp/PreDown/PostDown), binary payloads, and invalid sections.
 */
export function parseAndValidateWireGuardConfig(rawText: string): ParsedWireGuardConfig {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('WireGuard configuration file is empty.');
  }
  if (Buffer.byteLength(rawText, 'utf8') > MAX_CONFIG_BYTES) {
    throw new Error('WireGuard configuration file exceeds maximum allowed size (64 KB).');
  }
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(rawText)) {
    throw new Error('WireGuard configuration contains unsupported control or binary characters.');
  }

  let section: '' | 'interface' | 'peer' = '';
  let interfaceCount = 0;
  let peerCount = 0;
  const iface: Record<string, string> = {};
  const peer: Record<string, string> = {};

  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const cleanLine = lines[i].replace(/[#;].*$/, '').trim();
    if (!cleanLine) continue;

    if (cleanLine.startsWith('[') && cleanLine.endsWith(']')) {
      const sectionName = cleanLine.slice(1, -1).trim().toLowerCase();
      if (sectionName === 'interface') {
        interfaceCount++;
        section = 'interface';
      } else if (sectionName === 'peer') {
        peerCount++;
        section = 'peer';
      } else {
        throw new Error(`Unsupported WireGuard config section [${cleanLine.slice(1, -1).trim()}].`);
      }
      continue;
    }

    if (!section) {
      throw new Error(`Configuration entry on line ${i + 1} appears outside [Interface] or [Peer].`);
    }

    const eqIdx = cleanLine.indexOf('=');
    if (eqIdx <= 0) {
      throw new Error(`Malformed WireGuard directive on line ${i + 1}.`);
    }

    const key = cleanLine.slice(0, eqIdx).trim();
    const keyLower = key.toLowerCase();
    const val = cleanLine.slice(eqIdx + 1).trim();

    if (FORBIDDEN_WG_HOOK_KEYS.has(keyLower)) {
      throw new Error(
        `Unsafe WireGuard hook directive '${key}' is not permitted for browser-managed profiles.`
      );
    }

    if (section === 'interface') {
      iface[keyLower] = val;
    } else {
      peer[keyLower] = val;
    }
  }

  if (interfaceCount !== 1) {
    throw new Error('WireGuard profile must contain exactly one [Interface] section.');
  }
  if (peerCount !== 1) {
    throw new Error('WireGuard profile must contain a valid [Peer] section.');
  }

  const privateKey = iface.privatekey || '';
  if (!BASE64_KEY_RE.test(privateKey)) {
    throw new Error('WireGuard [Interface] PrivateKey is missing or invalid.');
  }

  const address = iface.address || '';
  if (!isValidCidrList(address)) {
    throw new Error('WireGuard [Interface] Address must be a valid CIDR (e.g. 10.0.0.2/32).');
  }

  const dnsList = (iface.dns || '')
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean);
  for (const dnsIp of dnsList) {
    const isV4 = /^(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)$/.test(dnsIp);
    let isV6 = false;
    if (!isV4 && dnsIp.includes(':')) {
      try {
        isV6 = new URL(`http://[${dnsIp}]`).hostname.startsWith('[');
      } catch {
        isV6 = false;
      }
    }
    if (!isV4 && !isV6) {
      throw new Error(`WireGuard [Interface] DNS entry '${dnsIp}' is not a valid IP address.`);
    }
  }

  const publicKey = peer.publickey || '';
  if (!BASE64_KEY_RE.test(publicKey)) {
    throw new Error('WireGuard [Peer] PublicKey is missing or invalid.');
  }

  if (peer.presharedkey && !BASE64_KEY_RE.test(peer.presharedkey)) {
    throw new Error('WireGuard [Peer] PresharedKey is invalid.');
  }

  const parsedEndpoint = parseEndpointHostPort(peer.endpoint || '');
  if (!parsedEndpoint) {
    throw new Error('WireGuard [Peer] Endpoint must be a valid host:port address.');
  }

  const allowedIpsStr = peer.allowedips || '';
  if (!isValidCidrList(allowedIpsStr)) {
    throw new Error('WireGuard [Peer] AllowedIPs must be a valid CIDR list (e.g. 0.0.0.0/0).');
  }

  let persistentKeepalive: number | undefined;
  if (peer.persistentkeepalive !== undefined) {
    const keepalive = Number(peer.persistentkeepalive);
    if (!Number.isInteger(keepalive) || keepalive < 0 || keepalive > 65535) {
      throw new Error('WireGuard [Peer] PersistentKeepalive must be an integer between 0 and 65535.');
    }
    persistentKeepalive = keepalive;
  }

  const normalizedLines = [
    '[Interface]',
    `PrivateKey = ${privateKey}`,
    `Address = ${address}`,
    ...(dnsList.length > 0 ? [`DNS = ${dnsList.join(', ')}`] : []),
    '',
    '[Peer]',
    `PublicKey = ${publicKey}`,
    ...(peer.presharedkey ? [`PresharedKey = ${peer.presharedkey}`] : []),
    `Endpoint = ${peer.endpoint.trim()}`,
    `AllowedIPs = ${allowedIpsStr}`,
    ...(persistentKeepalive !== undefined ? [`PersistentKeepalive = ${persistentKeepalive}`] : []),
    '',
  ];

  return {
    address,
    dns: dnsList,
    publicKey,
    endpointHost: parsedEndpoint.host,
    endpointPort: parsedEndpoint.port,
    endpoint: peer.endpoint.trim(),
    allowedIps: allowedIpsStr.split(',').map((item) => item.trim()).filter(Boolean),
    persistentKeepalive,
    normalizedConfigText: normalizedLines.join('\n'),
  };
}

interface StoredProfileManifest {
  activeProfileId: string | null;
  profiles: VpnProfileSummary[];
}

export class VpnController extends EventEmitter {
  private mode: NetworkRoutingMode = 'direct';
  private state: VpnTunnelState = 'disconnected';
  private activeConfig: VpnTunnelConfig | null = null;
  private activeProxy: ProxyConfig | null = null;
  private activeProxyRule = '';
  private activeBypassRules = '<local>';
  private verified = false;
  private serviceState: VpnServiceState = 'not-installed';
  private serviceInstalled = false;
  private serviceRunning = false;
  private handshakeVerified = false;
  private connectivityVerified = false;
  private lastHandshakeEpochSec: number | undefined;
  private requiresElevation = false;
  private lastBytesReceived = 0;
  private lastBytesSent = 0;
  private activeServiceBase: string | null = null;
  private message: string | undefined;
  private tunnelProcess: ChildProcess | null = null;
  private readonly managedSessions = new Set<Session>();
  private readonly profilesDir: string;
  private readonly execCommand: ExecCommandFn;
  private readonly connectivityChecker?: ConnectivityProbeFn;
  private readonly additionalSearchPaths: string[];
  private readonly handshakeTimeoutMs: number;
  private readonly serviceTimeoutMs: number;
  private readonly stopTimeoutMs: number;
  private readonly spawnProcess: SpawnProcessFn;

  private profiles: VpnProfileSummary[] = [];
  private activeProfileId: string | null = null;

  public readonly availableLocations = [
    { id: 'us-east', name: 'United States (WireGuard Profile)', country: 'US' },
    { id: 'eu-central', name: 'Europe (WireGuard Profile)', country: 'EU' },
    { id: 'asia-sg', name: 'Asia (WireGuard Profile)', country: 'Asia' },
  ];

  constructor(options: VpnControllerOptions = {}) {
    super();
    let defaultDir = path.join(process.cwd(), '.muthu-vpn-profiles');
    try {
      if (app && typeof app.getPath === 'function') {
        defaultDir = path.join(app.getPath('userData'), 'vpn-profiles');
      }
    } catch {
      // Unit test context without initialized Electron app
    }
    this.profilesDir = path.resolve(options.profilesDir || defaultDir);
    this.execCommand = options.execCommand || defaultExecCommand;
    this.spawnProcess = options.spawnProcess || spawn;
    this.connectivityChecker = options.connectivityChecker;
    this.additionalSearchPaths = options.additionalSearchPaths || [];
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 8000;
    this.serviceTimeoutMs = options.serviceTimeoutMs ?? 6000;
    this.stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this.loadProfileManifest();
  }

  public registerSession(session: Session): void {
    this.managedSessions.add(session);
    if (this.mode === 'proxy' && this.activeProxyRule) {
      void session.setProxy({ proxyRules: this.activeProxyRule, proxyBypassRules: this.activeBypassRules });
    }
  }

  public findWireGuardBinary(): string | null {
    return findExecutableOnSystem(
      DEFAULT_WIREGUARD_CANDIDATES,
      process.platform === 'win32' ? 'wireguard.exe' : 'wireguard',
      this.additionalSearchPaths
    );
  }

  public findWgBinary(): string | null {
    return findExecutableOnSystem(
      DEFAULT_WG_CANDIDATES,
      process.platform === 'win32' ? 'wg.exe' : 'wg',
      this.additionalSearchPaths
    );
  }

  public findOpenVpnBinary(): string | null {
    return findExecutableOnSystem(
      DEFAULT_OPENVPN_CANDIDATES,
      process.platform === 'win32' ? 'openvpn.exe' : 'openvpn',
      this.additionalSearchPaths
    );
  }

  private getManifestPath(): string {
    return path.join(this.profilesDir, 'profiles.json');
  }

  private ensureProfilesDir(): void {
    fs.mkdirSync(this.profilesDir, { recursive: true, mode: 0o700 });
  }

  private resolveManagedProfileConfigPath(serviceBase: string): string {
    if (!/^[a-z0-9-]+$/.test(serviceBase)) {
      throw new Error('Invalid managed WireGuard service identifier.');
    }
    const candidate = path.resolve(this.profilesDir, `${serviceBase}.conf`);
    const relative = path.relative(this.profilesDir, candidate);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Resolved profile path escapes managed profile storage.');
    }
    return candidate;
  }

  private loadProfileManifest(): void {
    try {
      const manifestPath = this.getManifestPath();
      if (!fs.existsSync(manifestPath)) {
        this.profiles = [];
        this.activeProfileId = null;
        return;
      }
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as StoredProfileManifest;
      if (Array.isArray(parsed.profiles)) {
        this.profiles = parsed.profiles.filter((profile) => {
          try {
            const confPath = this.resolveManagedProfileConfigPath(profile.serviceBase);
            return fs.existsSync(confPath);
          } catch {
            return false;
          }
        });
      }
      if (
        typeof parsed.activeProfileId === 'string' &&
        this.profiles.some((p) => p.id === parsed.activeProfileId)
      ) {
        this.activeProfileId = parsed.activeProfileId;
      } else {
        this.activeProfileId = this.profiles[0]?.id ?? null;
      }
    } catch {
      this.profiles = [];
      this.activeProfileId = null;
    }
  }

  private saveProfileManifest(): void {
    this.ensureProfilesDir();
    const manifest: StoredProfileManifest = {
      activeProfileId: this.activeProfileId,
      profiles: this.profiles,
    };
    fs.writeFileSync(this.getManifestPath(), JSON.stringify(manifest, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  public listProfiles(): { profiles: VpnProfileSummary[]; activeProfileId: string | null } {
    return {
      profiles: this.profiles.map((p) => ({ ...p })),
      activeProfileId: this.activeProfileId,
    };
  }

  public getActiveProfile(): VpnProfileSummary | null {
    if (!this.activeProfileId) return null;
    return this.profiles.find((p) => p.id === this.activeProfileId) || null;
  }

  /**
   * Import and strictly validate a user-selected WireGuard `.conf` file into app-managed private storage.
   * Rejects symlinks, traversal paths, oversized files, binary data, and command-execution hooks.
   */
  public importProfile(sourceFilePath: string): {
    profile: VpnProfileSummary;
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
    activeSwitchBlocked?: boolean;
    message?: string;
  } {
    if (typeof sourceFilePath !== 'string' || !sourceFilePath.trim()) {
      throw new Error('No WireGuard configuration file path was provided.');
    }
    if (sourceFilePath.includes('\0')) {
      throw new Error('Invalid null byte in configuration file path.');
    }

    const normalizedInput = path.normalize(sourceFilePath.trim());
    if (!path.isAbsolute(normalizedInput)) {
      throw new Error('WireGuard profile path must be an absolute path.');
    }
    const rawSegments = sourceFilePath.split(/[\\/]+/);
    if (rawSegments.includes('..')) {
      throw new Error('Path traversal segments are not allowed in WireGuard profile paths.');
    }
    if (path.extname(normalizedInput).toLowerCase() !== '.conf') {
      throw new Error('Only WireGuard .conf files are supported.');
    }

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(normalizedInput);
    } catch {
      throw new Error('Selected WireGuard configuration file does not exist.');
    }

    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error('Selected WireGuard configuration must be a regular non-symlink .conf file.');
    }
    if (lstat.size <= 0 || lstat.size > MAX_CONFIG_BYTES) {
      throw new Error('WireGuard configuration file size must be between 1 byte and 64 KB.');
    }

    const originalFileName = path.basename(normalizedInput);
    const tunnelBusy = this.hasActiveTunnelSession();
    const activeConnectedProfile = this.getDisplayedProfile();
    if (
      tunnelBusy &&
      activeConnectedProfile &&
      activeConnectedProfile.originalFileName === originalFileName
    ) {
      throw new Error(
        `Cannot overwrite '${originalFileName}' while its VPN tunnel is active. Disconnect first.`
      );
    }

    const rawContent = fs.readFileSync(normalizedInput, 'utf8');
    const parsed = parseAndValidateWireGuardConfig(rawContent);

    const profileId = crypto.randomUUID();
    const serviceBase = deriveWireGuardServiceBase(originalFileName, profileId);
    const serviceName = `WireGuardTunnel$${serviceBase}`;
    const storedPath = this.resolveManagedProfileConfigPath(serviceBase);

    this.ensureProfilesDir();
    fs.writeFileSync(storedPath, parsed.normalizedConfigText, {
      encoding: 'utf8',
      mode: 0o600,
    });

    const summary: VpnProfileSummary = {
      id: profileId,
      name: path.basename(originalFileName, path.extname(originalFileName)),
      originalFileName,
      serviceBase,
      serviceName,
      endpointHost: parsed.endpointHost,
      endpointPort: parsed.endpointPort,
      address: parsed.address,
      dns: parsed.dns,
      createdAt: Date.now(),
    };

    this.profiles = [
      summary,
      ...this.profiles.filter((p) => p.originalFileName !== originalFileName),
    ];

    let activeSwitchBlocked = false;
    let infoMessage: string | undefined;
    if (tunnelBusy) {
      activeSwitchBlocked = true;
      infoMessage = `Imported '${summary.name}'. Disconnect the active VPN tunnel before switching profiles.`;
    } else {
      this.activeProfileId = summary.id;
    }

    this.saveProfileManifest();
    this.emitStatus();

    return {
      profile: { ...summary },
      profiles: this.profiles.map((p) => ({ ...p })),
      activeProfileId: this.activeProfileId,
      activeSwitchBlocked,
      message: infoMessage,
    };
  }

  public hasActiveTunnelSession(): boolean {
    return (
      this.mode === 'vpn' &&
      (
        this.state === 'connected' ||
        this.state === 'connecting' ||
        this.state === 'disconnecting' ||
        this.serviceRunning ||
        this.serviceInstalled ||
        Boolean(this.activeServiceBase) ||
        Boolean(this.tunnelProcess) ||
        (this.state === 'error' && Boolean(this.activeConfig))
      )
    );
  }

  private getDisplayedProfile(): VpnProfileSummary | null {
    if (this.hasActiveTunnelSession() && this.activeConfig?.profileId) {
      const runningProfile = this.profiles.find((p) => p.id === this.activeConfig?.profileId);
      if (runningProfile) return runningProfile;
    }
    return this.getActiveProfile();
  }

  public setActiveProfile(profileId: string): {
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
  } {
    if (this.hasActiveTunnelSession()) {
      throw new Error('Disconnect the active VPN tunnel before switching to another profile.');
    }
    const found = this.profiles.find((p) => p.id === profileId);
    if (!found) {
      throw new Error('Selected WireGuard profile was not found.');
    }
    this.activeProfileId = found.id;
    this.saveProfileManifest();
    this.emitStatus();
    return this.listProfiles();
  }

  public async removeProfile(profileId: string): Promise<{
    profiles: VpnProfileSummary[];
    activeProfileId: string | null;
  }> {
    const found = this.profiles.find((p) => p.id === profileId);
    if (!found) {
      return this.listProfiles();
    }

    const targetsActiveTunnel =
      this.activeConfig?.profileId === profileId ||
      this.activeServiceBase === found.serviceBase;

    if (targetsActiveTunnel && this.hasActiveTunnelSession()) {
      await this.disconnectVpn();
      if (
        this.hasActiveTunnelSession() ||
        this.activeServiceBase === found.serviceBase ||
        this.activeConfig?.profileId === profileId
      ) {
        throw new Error(
          this.message ||
            `Cannot remove '${found.name}' because its VPN tunnel could not be stopped.`
        );
      }
    }

    try {
      const confPath = this.resolveManagedProfileConfigPath(found.serviceBase);
      if (fs.existsSync(confPath)) {
        fs.unlinkSync(confPath);
      }
    } catch (err) {
      console.warn(
        '[VPN] Failed removing stored profile config:',
        redactSensitiveVpnText(err instanceof Error ? err.message : String(err))
      );
    }

    this.profiles = this.profiles.filter((p) => p.id !== profileId);
    if (this.activeProfileId === profileId) {
      this.activeProfileId = this.hasActiveTunnelSession() && this.activeConfig?.profileId
        ? this.activeConfig.profileId
        : (this.profiles[0]?.id ?? null);
    }
    this.saveProfileManifest();
    this.emitStatus();
    return this.listProfiles();
  }

  private async queryWindowsServiceState(serviceName: string): Promise<{
    installed: boolean;
    running: boolean;
    state: VpnServiceState;
    requiresElevation: boolean;
  }> {
    const res = await this.execCommand('sc.exe', ['query', serviceName], 3000);
    const combined = `${res.stdout}\n${res.stderr}`;
    if (isElevationErrorText(combined)) {
      return {
        installed: false,
        running: false,
        state: 'error',
        requiresElevation: true,
      };
    }
    if (
      combined.includes('1060') ||
      combined.toLowerCase().includes('does not exist as an installed service')
    ) {
      return {
        installed: false,
        running: false,
        state: 'not-installed',
        requiresElevation: false,
      };
    }
    if (/\bSTATE\s*:\s*\d+\s+RUNNING\b/i.test(combined)) {
      return {
        installed: true,
        running: true,
        state: 'running',
        requiresElevation: false,
      };
    }
    if (/\bSTATE\s*:\s*\d+\s+START_PENDING\b/i.test(combined)) {
      return {
        installed: true,
        running: false,
        state: 'starting',
        requiresElevation: false,
      };
    }
    if (/\bSTATE\s*:\s*\d+\s+STOP_PENDING\b/i.test(combined)) {
      return {
        installed: true,
        running: false,
        state: 'stopping',
        requiresElevation: false,
      };
    }
    if (/\bSTATE\s*:\s*\d+\s+STOPPED\b/i.test(combined)) {
      return {
        installed: true,
        running: false,
        state: 'stopped',
        requiresElevation: false,
      };
    }
    return {
      installed: res.code === 0,
      running: false,
      state: res.code === 0 ? 'installed' : 'error',
      requiresElevation: false,
    };
  }

  private async queryWireGuardHandshake(
    wgBinary: string,
    serviceBase: string
  ): Promise<{
    handshakeVerified: boolean;
    lastHandshakeEpochSec?: number;
    bytesReceived: number;
    bytesSent: number;
    requiresElevation: boolean;
    errorDetail?: string;
  }> {
    const res = await this.execCommand(wgBinary, ['show', serviceBase, 'dump'], 3000);
    const combined = `${res.stdout}\n${res.stderr}`;
    if (isElevationErrorText(combined)) {
      return {
        handshakeVerified: false,
        bytesReceived: 0,
        bytesSent: 0,
        requiresElevation: true,
        errorDetail: 'Administrator privileges are required to inspect WireGuard tunnel handshakes.',
      };
    }
    if (res.code !== 0) {
      return {
        handshakeVerified: false,
        bytesReceived: 0,
        bytesSent: 0,
        requiresElevation: false,
        errorDetail: redactSensitiveVpnText(res.stderr || res.stdout || 'wg show failed').trim(),
      };
    }

    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    // wg show <iface> dump emits interface line + one tab-separated line per peer
    const peerLines = lines.slice(1);
    let latestHandshake = 0;
    let totalRx = 0;
    let totalTx = 0;

    for (const line of peerLines) {
      const cols = line.split('\t');
      if (cols.length >= 7) {
        const handshakeEpoch = Number(cols[4]) || 0;
        const rx = Number(cols[5]) || 0;
        const tx = Number(cols[6]) || 0;
        if (handshakeEpoch > latestHandshake) latestHandshake = handshakeEpoch;
        totalRx += rx;
        totalTx += tx;
      }
    }

    return {
      handshakeVerified: latestHandshake > 0,
      lastHandshakeEpochSec: latestHandshake > 0 ? latestHandshake : undefined,
      bytesReceived: totalRx,
      bytesSent: totalTx,
      requiresElevation: false,
    };
  }

  private async verifyOutboundTunnelConnectivity(timeoutMs = 5000): Promise<{
    ok: boolean;
    detail?: string;
  }> {
    if (this.connectivityChecker) {
      try {
        return await this.connectivityChecker(timeoutMs);
      } catch (err) {
        return {
          ok: false,
          detail: err instanceof Error ? err.message : 'tunnel connectivity probe threw',
        };
      }
    }

    const activeSession = [...this.managedSessions][0];
    if (!activeSession || typeof activeSession.fetch !== 'function') {
      return {
        ok: false,
        detail: 'No managed Electron session is available to verify outbound tunnel connectivity.',
      };
    }

    try {
      const res = await activeSession.fetch('https://api.ipify.org?format=json', {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const check = await verifyProxyProbeResponse(res);
      if (!check.ok) {
        return { ok: false, detail: check.reason || 'Outbound tunnel check failed' };
      }
      return { ok: true, detail: `Tunnel egress IP ${check.ip}` };
    } catch (err) {
      return {
        ok: false,
        detail: err instanceof Error ? err.message : 'Outbound tunnel connectivity check failed',
      };
    }
  }

  private async uninstallWireGuardService(
    serviceBase: string,
    wireguardBinary: string | null
  ): Promise<{
    commandSucceeded: boolean;
    requiresElevation: boolean;
    errorDetail?: string;
  }> {
    const errors: string[] = [];
    let elevationDetected = false;

    if (wireguardBinary) {
      const res = await this.execCommand(
        wireguardBinary,
        ['/uninstalltunnelservice', serviceBase],
        this.stopTimeoutMs
      );
      const out = redactSensitiveVpnText(`${res.stdout}\n${res.stderr}`).trim();
      if (isElevationErrorText(out)) {
        elevationDetected = true;
        this.requiresElevation = true;
      }
      if (res.code === 0) {
        return { commandSucceeded: true, requiresElevation: elevationDetected };
      }
      if (out) errors.push(out);
    }

    const serviceName = `WireGuardTunnel$${serviceBase}`;
    const stopRes = await this.execCommand('sc.exe', ['stop', serviceName], this.stopTimeoutMs);
    const stopOut = redactSensitiveVpnText(`${stopRes.stdout}\n${stopRes.stderr}`).trim();
    if (isElevationErrorText(stopOut)) {
      elevationDetected = true;
      this.requiresElevation = true;
    }
    if (stopRes.code !== 0 && !stopOut.includes('1060') && !stopOut.includes('1062') && stopOut) {
      errors.push(stopOut);
    }

    const delRes = await this.execCommand('sc.exe', ['delete', serviceName], this.stopTimeoutMs);
    const delOut = redactSensitiveVpnText(`${delRes.stdout}\n${delRes.stderr}`).trim();
    if (isElevationErrorText(delOut)) {
      elevationDetected = true;
      this.requiresElevation = true;
    }
    if (delRes.code !== 0 && !delOut.includes('1060') && delOut) {
      errors.push(delOut);
    }

    return {
      commandSucceeded: errors.length === 0 && !elevationDetected,
      requiresElevation: elevationDetected,
      errorDetail: errors.length > 0 ? errors.join('; ') : undefined,
    };
  }

  private async terminateOpenVpnProcess(proc: ChildProcess): Promise<{
    exited: boolean;
    errorDetail?: string;
  }> {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return { exited: true };
    }

    const waitMs = Math.max(300, Math.min(this.stopTimeoutMs, 3000));
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (exited: boolean, errorDetail?: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve({ exited, errorDetail });
      };

      const onExit = () => done(true);
      const onError = (err: Error) => done(false, redactSensitiveVpnText(err.message));

      proc.once('exit', onExit);
      proc.once('close', onExit);
      proc.once('error', onError);

      timer = setTimeout(() => {
        proc.removeListener('exit', onExit);
        proc.removeListener('close', onExit);
        proc.removeListener('error', onError);
        if (proc.exitCode !== null || proc.signalCode !== null) {
          done(true);
          return;
        }
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        killTimer = setTimeout(() => {
          if (proc.exitCode !== null || proc.signalCode !== null) {
            done(true);
          } else {
            done(false, 'OpenVPN process did not terminate within the stop timeout.');
          }
        }, 100);
      }, waitMs);

      try {
        const signaled = proc.kill('SIGTERM');
        if (!signaled && proc.exitCode === null && proc.signalCode === null) {
          proc.removeListener('exit', onExit);
          proc.removeListener('close', onExit);
          proc.removeListener('error', onError);
          done(false, 'OpenVPN process refused termination signal.');
          return;
        }
      } catch (err) {
        proc.removeListener('exit', onExit);
        proc.removeListener('close', onExit);
        proc.removeListener('error', onError);
        done(false, redactSensitiveVpnText(err instanceof Error ? err.message : String(err)));
        return;
      }
    });
  }

  /**
   * Connect using a validated WireGuard configuration profile (from app-managed storage or custom config).
   * Enforces: prior active tunnel disconnect check -> binary detection -> config validation ->
   * service install -> service RUNNING check -> peer handshake verification -> outbound connectivity check.
   */
  async connectVpn(locationId: string, customConfig?: Partial<VpnTunnelConfig>): Promise<NetworkPrivacyStatus> {
    const loc = this.availableLocations.find((l) => l.id === locationId) || this.availableLocations[0];
    const protocol: TunnelProtocol = customConfig?.protocol || 'wireguard';

    // Never leave an earlier active/errored tunnel orphaned or switch profiles if disconnect fails
    if (this.hasActiveTunnelSession()) {
      await this.disconnectVpn();
      if (this.hasActiveTunnelSession()) {
        return this.getStatus();
      }
    }

    this.mode = 'vpn';
    this.state = 'connecting';
    this.verified = false;
    this.serviceRunning = false;
    this.serviceInstalled = false;
    this.serviceState = 'not-installed';
    this.handshakeVerified = false;
    this.connectivityVerified = false;
    this.lastHandshakeEpochSec = undefined;
    this.requiresElevation = false;
    this.message = `Validating ${protocol === 'wireguard' ? 'WireGuard' : 'OpenVPN'} configuration...`;
    this.emitStatus();

    if (protocol === 'openvpn') {
      const ovpnBinary = this.findOpenVpnBinary();
      if (!ovpnBinary) {
        this.state = 'error';
        this.serviceState = 'not-installed';
        this.activeConfig = null;
        this.message = 'OpenVPN executable was not found in Program Files or PATH.';
        this.emitStatus();
        return this.getStatus();
      }
      if (!customConfig?.configPath || !fs.existsSync(customConfig.configPath)) {
        this.state = 'error';
        this.serviceState = 'not-installed';
        this.activeConfig = null;
        this.message = 'Please select a valid OpenVPN .ovpn profile before connecting.';
        this.emitStatus();
        return this.getStatus();
      }
      return this.connectOpenVpnProcess(ovpnBinary, customConfig.configPath, loc.name, customConfig.endpoint);
    }

    // 1. Locate WireGuard binaries
    const wgGuiBinary = this.findWireGuardBinary();
    const wgCliBinary = this.findWgBinary();
    if (!wgGuiBinary) {
      this.state = 'error';
      this.serviceState = 'not-installed';
      this.serviceInstalled = false;
      this.activeConfig = null;
      this.message =
        'WireGuard is not installed (wireguard.exe not found in Program Files or PATH). Install WireGuard from https://www.wireguard.com/install/.';
      this.emitStatus();
      return this.getStatus();
    }

    // 2. Resolve profile or explicit validated configPath
    let selectedProfile: VpnProfileSummary | null = null;
    if (customConfig?.profileId) {
      selectedProfile = this.profiles.find((p) => p.id === customConfig.profileId) || null;
      if (selectedProfile) {
        this.activeProfileId = selectedProfile.id;
        this.saveProfileManifest();
      }
    } else if (customConfig?.configPath) {
      try {
        const imported = this.importProfile(customConfig.configPath);
        selectedProfile = imported.profile;
      } catch (err) {
        this.state = 'error';
        this.activeConfig = null;
        this.message = redactSensitiveVpnText(err instanceof Error ? err.message : 'Invalid WireGuard profile.');
        this.emitStatus();
        return this.getStatus();
      }
    } else {
      selectedProfile = this.getActiveProfile();
    }

    if (!selectedProfile) {
      this.state = 'error';
      this.serviceState = 'not-installed';
      this.serviceInstalled = false;
      this.activeConfig = null;
      this.message = 'No WireGuard configuration profile selected. Import a valid .conf profile first.';
      this.emitStatus();
      return this.getStatus();
    }

    let managedConfigPath: string;
    try {
      managedConfigPath = this.resolveManagedProfileConfigPath(selectedProfile.serviceBase);
      const raw = fs.readFileSync(managedConfigPath, 'utf8');
      parseAndValidateWireGuardConfig(raw);
    } catch (err) {
      this.state = 'error';
      this.activeConfig = null;
      this.message = redactSensitiveVpnText(
        err instanceof Error ? err.message : 'Selected WireGuard configuration could not be validated.'
      );
      this.emitStatus();
      return this.getStatus();
    }

    const serviceBase = selectedProfile.serviceBase;
    const serviceName = `WireGuardTunnel$${serviceBase}`;
    this.activeConfig = {
      protocol: 'wireguard',
      configPath: managedConfigPath,
      interfaceName: serviceBase,
      serviceBase,
      serviceName,
      endpoint: selectedProfile.endpointHost
        ? `${selectedProfile.endpointHost}:${selectedProfile.endpointPort}`
        : loc.name,
      location: selectedProfile.name || loc.name,
      dnsServers: selectedProfile.dns,
      profileId: selectedProfile.id,
    };

    // Clear stale service instance with the same base if present
    const preStatus = await this.queryWindowsServiceState(serviceName);
    if (preStatus.requiresElevation) {
      this.state = 'error';
      this.serviceState = 'error';
      this.requiresElevation = true;
      this.activeConfig = null;
      this.message = 'Administrator privileges (UAC elevation) are required to query or manage Windows WireGuard tunnel services.';
      this.emitStatus();
      return this.getStatus();
    }
    if (preStatus.installed) {
      await this.uninstallWireGuardService(serviceBase, wgGuiBinary);
    }

    // 3. Install and start WireGuard Windows tunnel service
    this.serviceState = 'starting';
    this.message = `Installing WireGuard tunnel service (${serviceName})...`;
    this.emitStatus();

    const installRes = await this.execCommand(
      wgGuiBinary,
      ['/installtunnelservice', managedConfigPath],
      this.serviceTimeoutMs
    );
    const installOutput = `${installRes.stdout}\n${installRes.stderr}`;

    if (installRes.code !== 0) {
      const elevatedNeeded = isElevationErrorText(installOutput);
      this.state = 'error';
      this.serviceState = 'error';
      this.serviceInstalled = false;
      this.requiresElevation = elevatedNeeded;
      this.activeConfig = null;
      this.message = elevatedNeeded
        ? `Administrator privileges required to install ${serviceName}. Restart Muthu Browser as Administrator to control Windows tunnel services.`
        : `Failed to install WireGuard service (${serviceName}): ${redactSensitiveVpnText(installOutput).trim() || `exit code ${installRes.code}`}`;
      this.emitStatus();
      return this.getStatus();
    }

    this.activeServiceBase = serviceBase;

    // 4. Poll Windows SCM until service reaches RUNNING
    const serviceDeadline = Date.now() + this.serviceTimeoutMs;
    let svcStatus = await this.queryWindowsServiceState(serviceName);
    while (!svcStatus.running && Date.now() < serviceDeadline) {
      if (svcStatus.requiresElevation) break;
      await new Promise((r) => setTimeout(r, 250));
      svcStatus = await this.queryWindowsServiceState(serviceName);
    }

    this.serviceInstalled = svcStatus.installed;
    this.serviceRunning = svcStatus.running;
    this.serviceState = svcStatus.state;
    this.requiresElevation = svcStatus.requiresElevation;

    if (!svcStatus.running) {
      await this.uninstallWireGuardService(serviceBase, wgGuiBinary);
      const cleanupCheck = await this.queryWindowsServiceState(serviceName);
      this.activeServiceBase = cleanupCheck.installed ? serviceBase : null;
      this.serviceInstalled = cleanupCheck.installed;
      this.serviceRunning = cleanupCheck.running;
      this.serviceState = cleanupCheck.installed ? cleanupCheck.state : 'not-installed';
      if (!cleanupCheck.installed) this.activeConfig = null;
      this.state = 'error';
      this.message = svcStatus.requiresElevation
        ? `Administrator privileges required to query ${serviceName}.`
        : `WireGuard service ${serviceName} failed to enter RUNNING state (state: ${svcStatus.state}).`;
      this.emitStatus();
      return this.getStatus();
    }

    // 5. Verify genuine peer handshake via `wg.exe show <serviceBase> dump`
    if (!wgCliBinary) {
      await this.uninstallWireGuardService(serviceBase, wgGuiBinary);
      const cleanupCheck = await this.queryWindowsServiceState(serviceName);
      this.activeServiceBase = cleanupCheck.installed ? serviceBase : null;
      this.serviceInstalled = cleanupCheck.installed;
      this.serviceRunning = cleanupCheck.running;
      this.serviceState = cleanupCheck.installed ? cleanupCheck.state : 'not-installed';
      if (!cleanupCheck.installed) this.activeConfig = null;
      this.state = 'error';
      this.message = `Tunnel service ${serviceName} started, but wg.exe was not found to verify WireGuard peer handshake.`;
      this.emitStatus();
      return this.getStatus();
    }

    this.message = `Tunnel service ${serviceName} running; waiting for WireGuard peer handshake...`;
    this.emitStatus();

    const handshakeDeadline = Date.now() + this.handshakeTimeoutMs;
    let handshakeCheck = await this.queryWireGuardHandshake(wgCliBinary, serviceBase);
    while (!handshakeCheck.handshakeVerified && !handshakeCheck.requiresElevation && Date.now() < handshakeDeadline) {
      await new Promise((r) => setTimeout(r, 300));
      handshakeCheck = await this.queryWireGuardHandshake(wgCliBinary, serviceBase);
    }

    this.lastHandshakeEpochSec = handshakeCheck.lastHandshakeEpochSec;
    this.lastBytesReceived = handshakeCheck.bytesReceived;
    this.lastBytesSent = handshakeCheck.bytesSent;
    this.handshakeVerified = handshakeCheck.handshakeVerified;
    this.requiresElevation = handshakeCheck.requiresElevation;

    if (!handshakeCheck.handshakeVerified) {
      this.verified = false;
      this.connectivityVerified = false;
      this.state = 'error';
      this.message = handshakeCheck.requiresElevation
        ? `Tunnel service ${serviceName} is running, but Administrator privileges are required for wg.exe handshake verification.`
        : `WireGuard service ${serviceName} is RUNNING, but peer handshake did not complete${handshakeCheck.errorDetail ? ` (${handshakeCheck.errorDetail})` : ''}. Tunnel was torn down.`;
      await this.uninstallWireGuardService(serviceBase, wgGuiBinary);
      const cleanupCheck = await this.queryWindowsServiceState(serviceName);
      this.activeServiceBase = cleanupCheck.installed ? serviceBase : null;
      this.serviceInstalled = cleanupCheck.installed;
      this.serviceRunning = cleanupCheck.running;
      this.serviceState = cleanupCheck.installed ? cleanupCheck.state : 'not-installed';
      if (!cleanupCheck.installed) this.activeConfig = null;
      this.emitStatus();
      return this.getStatus();
    }

    // 6. Verify outbound tunnel connectivity before declaring connected
    const connResult = await this.verifyOutboundTunnelConnectivity(5000);
    this.connectivityVerified = connResult.ok;

    if (!connResult.ok) {
      await this.uninstallWireGuardService(serviceBase, wgGuiBinary);
      const cleanupCheck = await this.queryWindowsServiceState(serviceName);
      this.activeServiceBase = cleanupCheck.installed ? serviceBase : null;
      this.serviceInstalled = cleanupCheck.installed;
      this.serviceRunning = cleanupCheck.running;
      this.serviceState = cleanupCheck.installed ? cleanupCheck.state : 'not-installed';
      if (!cleanupCheck.installed) this.activeConfig = null;
      this.verified = false;
      this.state = 'error';
      this.message = `WireGuard peer handshake succeeded, but outbound connectivity check failed (${connResult.detail || 'unreachable'}). Tunnel service uninstalled.`;
      this.emitStatus();
      return this.getStatus();
    }

    selectedProfile.lastUsedAt = Date.now();
    this.saveProfileManifest();

    this.verified = true;
    this.state = 'connected';
    this.message = `WireGuard tunnel ${serviceName} connected and verified (${connResult.detail || 'handshake + connectivity OK'}).`;
    this.emitStatus();
    return this.getStatus();
  }

  private async connectOpenVpnProcess(
    binaryPath: string,
    configPath: string,
    locationName: string,
    endpoint?: string
  ): Promise<NetworkPrivacyStatus> {
    try {
      const child = this.spawnProcess(binaryPath, ['--config', configPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.tunnelProcess = child;

      const readiness = await new Promise<{ connected: boolean; error?: string }>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ connected: false, error: 'OpenVPN initialization timed out.' });
          }
        }, this.handshakeTimeoutMs);

        const finish = (connected: boolean, error?: string) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve({ connected, error });
          }
        };

        child.once('error', (err) => finish(false, redactSensitiveVpnText(err.message)));
        child.once('exit', (code) => finish(false, `OpenVPN exited with code ${code ?? 'unknown'}`));
        const onData = (buf: Buffer) => {
          const text = buf.toString();
          if (text.includes('Initialization Sequence Completed')) finish(true);
          else if (text.includes('AUTH_FAILED') || text.includes('TLS Error')) {
            finish(false, redactSensitiveVpnText(text.trim().slice(0, 140)));
          }
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
      });

      if (!readiness.connected) {
        try {
          child.kill();
        } catch {
          // ignore
        }
        this.tunnelProcess = null;
        this.state = 'error';
        this.serviceState = 'not-installed';
        this.verified = false;
        this.message = readiness.error || 'OpenVPN verification failed.';
        this.emitStatus();
        return this.getStatus();
      }

      this.activeConfig = {
        protocol: 'openvpn',
        configPath,
        interfaceName: 'openvpn-tun0',
        endpoint: endpoint || path.basename(configPath),
        location: locationName,
      };
      this.serviceState = 'running';
      this.serviceRunning = true;
      this.handshakeVerified = true;
      this.connectivityVerified = true;
      this.verified = true;
      this.state = 'connected';
      this.message = undefined;
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      this.state = 'error';
      this.verified = false;
      this.message = redactSensitiveVpnText(err instanceof Error ? err.message : 'OpenVPN startup failed');
      this.emitStatus();
      return this.getStatus();
    }
  }

  /**
   * Disconnect VPN tunnel, verify full termination of OpenVPN process and/or WireGuard Windows service,
   * and restore direct mode ONLY once termination is actually confirmed.
   */
  async disconnectVpn(): Promise<NetworkPrivacyStatus> {
    const serviceToRemove = this.activeServiceBase || this.activeConfig?.serviceBase || null;
    if (
      this.mode === 'direct' &&
      this.state === 'disconnected' &&
      !serviceToRemove &&
      !this.tunnelProcess &&
      !this.serviceRunning &&
      !this.serviceInstalled
    ) {
      return this.getStatus();
    }

    const wasVpn = this.mode === 'vpn' || Boolean(serviceToRemove) || Boolean(this.tunnelProcess);
    if (wasVpn) {
      this.mode = 'vpn';
      this.state = 'disconnecting';
      this.serviceState = serviceToRemove ? 'stopping' : (this.tunnelProcess ? 'stopping' : this.serviceState);
      this.emitStatus();
    }

    // 1. Handle OpenVPN child process termination separately and verify exit
    if (this.tunnelProcess) {
      const procResult = await this.terminateOpenVpnProcess(this.tunnelProcess);
      if (!procResult.exited) {
        this.mode = 'vpn';
        this.state = 'error';
        this.verified = false;
        this.handshakeVerified = false;
        this.connectivityVerified = false;
        this.serviceInstalled = false;
        this.serviceRunning = true;
        this.serviceState = 'running';
        this.message = procResult.errorDetail || 'OpenVPN process could not be terminated; tunnel may still be running.';
        this.emitStatus();
        return this.getStatus();
      }
      this.tunnelProcess = null;
      this.serviceRunning = false;
      this.serviceInstalled = false;
      this.serviceState = 'not-installed';
    }

    // 2. Handle Windows WireGuard service removal and verify post-removal state
    if (serviceToRemove) {
      const serviceName = `WireGuardTunnel$${serviceToRemove}`;
      const uninstallRes = await this.uninstallWireGuardService(serviceToRemove, this.findWireGuardBinary());

      let postCheck = await this.queryWindowsServiceState(serviceName);
      const settleDeadline = Date.now() + Math.min(this.stopTimeoutMs, 1200);
      while (
        !postCheck.requiresElevation &&
        (postCheck.state === 'stopping' || (uninstallRes.commandSucceeded && postCheck.installed)) &&
        Date.now() < settleDeadline
      ) {
        await new Promise((r) => setTimeout(r, 150));
        postCheck = await this.queryWindowsServiceState(serviceName);
      }

      const elevationRequired = postCheck.requiresElevation || uninstallRes.requiresElevation;
      this.requiresElevation = elevationRequired;

      if (elevationRequired) {
        this.mode = 'vpn';
        this.state = 'error';
        this.verified = false;
        this.handshakeVerified = false;
        this.connectivityVerified = false;
        this.serviceInstalled = true;
        this.serviceRunning = postCheck.running;
        this.serviceState = postCheck.running ? 'running' : 'error';
        this.activeServiceBase = serviceToRemove;
        this.message = `Administrator privileges (UAC elevation) are required to stop or remove ${serviceName}. Tunnel may still be active.`;
        this.emitStatus();
        return this.getStatus();
      }

      if (postCheck.running || postCheck.state === 'stopping' || postCheck.installed) {
        this.mode = 'vpn';
        this.verified = false;
        this.handshakeVerified = false;
        this.connectivityVerified = false;
        this.serviceInstalled = true;
        this.serviceRunning = postCheck.running;
        this.serviceState = postCheck.state === 'stopping' ? 'stopping' : (postCheck.running ? 'running' : postCheck.state);
        this.activeServiceBase = serviceToRemove;
        this.state = postCheck.state === 'stopping' ? 'disconnecting' : 'error';

        if (postCheck.running) {
          this.message = `WireGuard service ${serviceName} is STILL RUNNING after uninstall attempt${uninstallRes.errorDetail ? ` (${uninstallRes.errorDetail})` : ''}. Direct mode withheld.`;
        } else if (postCheck.state === 'stopping') {
          this.message = `WireGuard service ${serviceName} is still stopping in Windows SCM. Direct mode withheld until stopped.`;
        } else {
          this.message = `WireGuard service ${serviceName} could not be uninstalled (state: ${postCheck.state})${uninstallRes.errorDetail ? ` (${uninstallRes.errorDetail})` : ''}.`;
        }

        this.emitStatus();
        return this.getStatus();
      }

      this.serviceInstalled = false;
      this.serviceRunning = false;
      this.serviceState = 'not-installed';
      this.activeServiceBase = null;
    }

    // 3. Only now that termination is verified, reset active tunnel metadata and restore direct mode
    this.mode = 'direct';
    this.state = 'disconnected';
    this.verified = false;
    this.handshakeVerified = false;
    this.connectivityVerified = false;
    this.requiresElevation = false;
    this.lastHandshakeEpochSec = undefined;
    this.lastBytesReceived = 0;
    this.lastBytesSent = 0;
    this.activeConfig = null;
    this.message = undefined;

    await Promise.all(
      [...this.managedSessions].map(async (s) => {
        await s.setProxy({ proxyRules: '' });
        await s.clearHostResolverCache();
      })
    );

    this.emitStatus();
    return this.getStatus();
  }

  async shutdown(): Promise<void> {
    if (this.hasActiveTunnelSession()) {
      await this.disconnectVpn();
    }
  }

  /**
   * Configure HTTP / HTTPS / SOCKS5 Proxy (explicitly distinguished from VPN tunnels).
   * Enforces strict 2xx + valid JSON IP probe verification through managed Electron session.
   */
  async setProxy(config: ProxyConfig, options: SetProxyOptions = {}): Promise<NetworkPrivacyStatus> {
    if (this.hasActiveTunnelSession()) {
      await this.disconnectVpn();
      if (this.hasActiveTunnelSession()) {
        return this.getStatus();
      }
    }

    this.mode = 'proxy';
    this.activeProxy = config;
    this.verified = false;
    this.handshakeVerified = false;
    this.connectivityVerified = false;
    this.state = 'connecting';

    const rule = `${config.protocol}://${config.host}:${config.port}`;
    const bypassRules = options.proxyBypassRules ?? '<local>';
    this.activeProxyRule = rule;
    this.activeBypassRules = bypassRules;
    this.emitStatus();

    if (this.managedSessions.size === 0) {
      this.state = 'error';
      this.message = `${config.protocol.toUpperCase()} proxy configured, but no managed Electron session is available to verify reachability.`;
      this.emitStatus();
      return this.getStatus();
    }

    try {
      await Promise.all(
        [...this.managedSessions].map(async (s) => {
          await s.setProxy({ proxyRules: rule, proxyBypassRules: bypassRules });
          await s.clearHostResolverCache();
          await s.clearAuthCache();
        })
      );
    } catch (err) {
      this.state = 'error';
      this.activeProxyRule = '';
      this.message = `Failed to configure ${config.protocol.toUpperCase()} proxy: ${err instanceof Error ? err.message : 'setProxy failed'}`;
      this.emitStatus();
      return this.getStatus();
    }

    const activeSession = [...this.managedSessions][0];
    const probeUrl = options.verifyUrl || 'https://api.ipify.org?format=json';
    if (typeof (activeSession as unknown as { resolveProxy?: (u: string) => Promise<string> }).resolveProxy === 'function') {
      const resolved = await (activeSession as unknown as { resolveProxy: (u: string) => Promise<string> }).resolveProxy(probeUrl);
      if (!resolved || resolved.trim().toUpperCase().startsWith('DIRECT')) {
        this.state = 'error';
        this.verified = false;
        this.message = `${config.protocol.toUpperCase()} proxy fail-closed check failed (resolved to DIRECT).`;
        this.emitStatus();
        return this.getStatus();
      }
    }

    if (typeof activeSession.fetch !== 'function') {
      this.state = 'error';
      this.verified = false;
      this.message = `${config.protocol.toUpperCase()} proxy enforced fail-closed, but managed session.fetch is unavailable to verify reachability.`;
      this.emitStatus();
      return this.getStatus();
    }

    try {
      const res = await activeSession.fetch(probeUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(options.probeTimeoutMs ?? 5000),
      });
      const verification = await verifyProxyProbeResponse(res);
      if (!verification.ok) {
        this.state = 'error';
        this.verified = false;
        this.connectivityVerified = false;
        this.message = `${config.protocol.toUpperCase()} proxy verification failed (${verification.reason ?? 'invalid probe response'}) (fail-closed retained).`;
        this.emitStatus();
        return this.getStatus();
      }
      this.verified = true;
      this.connectivityVerified = true;
      this.state = 'connected';
      this.message = `${config.protocol.toUpperCase()} proxy verified via managed session (${rule}, egress IP ${verification.ip})`;
      this.emitStatus();
      return this.getStatus();
    } catch (err) {
      this.verified = false;
      this.connectivityVerified = false;
      this.state = 'error';
      this.message = `${config.protocol.toUpperCase()} proxy (${rule}) unreachable: ${err instanceof Error ? err.message : 'connection failed'} (fail-closed retained).`;
      this.emitStatus();
      return this.getStatus();
    }
  }

  /**
   * Clear proxy/VPN and restore direct internet connection ONLY if tunnel termination succeeds.
   */
  async setDirect(): Promise<NetworkPrivacyStatus> {
    if (this.hasActiveTunnelSession()) {
      await this.disconnectVpn();
      if (this.hasActiveTunnelSession()) {
        return this.getStatus();
      }
    }

    this.mode = 'direct';
    this.state = 'disconnected';
    this.verified = false;
    this.handshakeVerified = false;
    this.connectivityVerified = false;
    this.activeProxy = null;
    this.activeProxyRule = '';

    await Promise.all(
      [...this.managedSessions].map(async (s) => {
        await s.setProxy({ proxyRules: '' });
        await s.clearHostResolverCache();
        await s.clearAuthCache();
      })
    );

    this.message = undefined;
    this.emitStatus();
    return this.getStatus();
  }

  public getStatus(): NetworkPrivacyStatus {
    let networkMode: NetworkMode = 'direct';
    let transportEncrypted = false;
    if (this.mode === 'proxy' && this.activeProxy) {
      if (this.activeProxy.protocol === 'https') {
        networkMode = 'https-proxy';
        transportEncrypted = true;
      } else if (this.activeProxy.protocol === 'http') {
        networkMode = 'http-proxy';
      } else {
        networkMode = 'socks5-proxy';
      }
    } else if (this.mode === 'vpn') {
      networkMode = this.activeConfig?.protocol === 'openvpn' ? 'openvpn-vpn' : 'wireguard-vpn';
      transportEncrypted = this.state === 'connected';
    }

    const displayedProfile = this.getDisplayedProfile();
    const isVerified = this.state === 'connected' && this.verified;
    return {
      mode: this.mode,
      networkMode,
      state: this.state,
      selectedLocation:
        this.mode === 'proxy' && this.activeProxy
          ? (this.activeProxy.label || `${this.activeProxy.protocol.toUpperCase()} ${this.activeProxy.host}:${this.activeProxy.port}`)
          : (displayedProfile?.name || this.activeConfig?.location || 'Direct Connection'),
      verified: isVerified,
      transportEncrypted,
      tunnelInfo: {
        protocol: this.mode === 'vpn' ? (this.activeConfig?.protocol || 'wireguard') : undefined,
        endpoint: this.mode === 'vpn' ? (this.activeConfig?.endpoint || undefined) : undefined,
        interfaceName: this.mode === 'vpn' ? (this.activeConfig?.serviceBase || this.activeConfig?.interfaceName) : undefined,
        serviceName: this.activeConfig?.serviceName,
        serviceState: this.serviceState,
        bytesReceived: this.lastBytesReceived || undefined,
        bytesSent: this.lastBytesSent || undefined,
        lastHandshake: this.lastHandshakeEpochSec
          ? new Date(this.lastHandshakeEpochSec * 1000).toISOString()
          : undefined,
        lastHandshakeEpochSec: this.lastHandshakeEpochSec,
        handshakeVerified: this.handshakeVerified,
        connectivityVerified: this.connectivityVerified,
        verified: this.mode === 'vpn' && isVerified,
      },
      proxyInfo: this.activeProxy ? { ...this.activeProxy } : undefined,
      selectedProfile: displayedProfile,
      serviceState: this.serviceState,
      serviceInstalled: this.serviceInstalled,
      serviceRunning: this.serviceRunning,
      handshakeVerified: this.handshakeVerified,
      connectivityVerified: this.connectivityVerified,
      lastHandshakeEpochSec: this.lastHandshakeEpochSec,
      requiresElevation: this.requiresElevation,
      message: this.message,
    };
  }

  public getVpnStatus(region: VpnRegion = 'US'): VpnStatus {
    const netStatus = this.getStatus();
    const mappedState: VpnConnectionState = netStatus.state;
    return {
      enabled: netStatus.mode === 'vpn' && netStatus.state !== 'disconnected',
      region,
      state: mappedState,
      mode: netStatus.networkMode,
      protocol: netStatus.mode === 'vpn' ? (this.activeConfig?.protocol || 'wireguard') : undefined,
      verified: netStatus.verified,
      transportEncrypted: netStatus.transportEncrypted,
      endpoint:
        netStatus.tunnelInfo.endpoint ||
        (netStatus.selectedProfile?.endpointHost && netStatus.selectedProfile?.endpointPort
          ? `${netStatus.selectedProfile.endpointHost}:${netStatus.selectedProfile.endpointPort}`
          : 'No WireGuard profile active'),
      message: netStatus.message,
      selectedProfile: netStatus.selectedProfile,
      serviceState: netStatus.serviceState,
      serviceInstalled: netStatus.serviceInstalled,
      serviceRunning: netStatus.serviceRunning,
      handshakeVerified: netStatus.handshakeVerified,
      connectivityVerified: netStatus.connectivityVerified,
      lastHandshakeEpochSec: netStatus.lastHandshakeEpochSec,
      requiresElevation: netStatus.requiresElevation,
    };
  }

  private emitStatus(): void {
    this.emit('status-changed', this.getStatus());
  }
}
