import type { IsshUserProfileBundle } from '../ai/profileBundle';
import {
  clearLocalE2eeVault,
  decryptCloudProfile,
  decryptThreadData,
  deriveAuthVerifier,
  encryptCloudProfile,
  encryptThreadData,
  ensureVaultDek,
  initVaultFromLoginPassword,
  loadLocalE2eeVault,
  rewrapVaultWithNewPassword,
  type LocalE2eeVault,
} from './e2eeCrypto';

export interface CloudUser {
  id: string;
  email: string;
  nickname: string;
  avatarUrl: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  vipExpireAt: number;
  vipActive: boolean;
  createdAt: number;
}

export interface SyncHeartbeatResponse {
  vipActive: boolean;
  vipExpireAt: number;
  hasCloudProfile: boolean;
  profileVersion: number;
  threadsMaxVersion: number;
}

export interface CloudThreadEnvelope {
  threadId: string;
  version?: number;
  deleted: boolean;
  updatedAt: number;
  data?: unknown;
}

const SERVER_URL_KEY = 'issh.cloud.server_url.v1';
const TOKEN_KEY = 'issh.cloud.token.v1';
const REFRESH_TOKEN_KEY = 'issh.cloud.refresh_token.v1';
const USER_KEY = 'issh.cloud.user.v1';
const SYNC_META_KEY = 'issh.cloud.sync_meta.v1';

const DEFAULT_CLOUD_SERVER_URL = 'https://jdevhub.cccg.top';
export const ISSH_API_PREFIX = '/api/v1/apps/issh';

export function getCloudServerUrl(): string {
  // On Web build served from the same origin (not Vite dev server on :1420 and not Tauri), use current origin
  if (
    typeof window !== 'undefined' &&
    window.location.port !== '1420' &&
    !window.location.origin.startsWith('tauri://') &&
    !window.location.origin.startsWith('http://tauri.localhost')
  ) {
    return window.location.origin;
  }
  return DEFAULT_CLOUD_SERVER_URL;
}

export function setCloudServerUrl(url: string) {
  localStorage.setItem(SERVER_URL_KEY, url.trim().replace(/\/+$/, ''));
}

export function getCloudToken(): string {
  return localStorage.getItem(TOKEN_KEY) ?? '';
}

export function setCloudToken(token: string) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

function getRefreshToken(): string {
  return localStorage.getItem(REFRESH_TOKEN_KEY) ?? '';
}

function setRefreshToken(token: string) {
  if (token) localStorage.setItem(REFRESH_TOKEN_KEY, token);
  else localStorage.removeItem(REFRESH_TOKEN_KEY);
}

export function getCachedCloudUser(): CloudUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as CloudUser) : null;
  } catch {
    return null;
  }
}

export function setCachedCloudUser(user: CloudUser | null) {
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
  else localStorage.removeItem(USER_KEY);
}

export function getSyncMeta(): {
  userId?: string;
  profileVersion: number;
  threadsMaxVersion: number;
  lastSyncedAt: number;
} {
  try {
    const raw = localStorage.getItem(SYNC_META_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return { profileVersion: 0, threadsMaxVersion: 0, lastSyncedAt: 0 };
}

export function setSyncMeta(meta: {
  userId?: string;
  profileVersion: number;
  threadsMaxVersion: number;
  lastSyncedAt: number;
}) {
  localStorage.setItem(SYNC_META_KEY, JSON.stringify(meta));
}

export function resolveAvatarUrl(avatarUrl: string): string {
  if (!avatarUrl) return '';
  if (avatarUrl.startsWith('http://') || avatarUrl.startsWith('https://')) {
    return avatarUrl;
  }
  return `${getCloudServerUrl()}${avatarUrl}`;
}

export class CloudApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface RawServerUser {
  id: string;
  email: string;
  nickname: string;
  avatarKey?: string;
  avatarUrl?: string;
  status: string;
  createdAt?: string | number;
}

interface RawEntitlement {
  entitlementKey: string;
  status: string;
  expiresAt?: string | null;
}

function mapServerUser(raw: RawServerUser, entitlements?: RawEntitlement[]): CloudUser {
  const prev = getCachedCloudUser();
  let vipActive = prev && prev.id === raw.id ? prev.vipActive : false;
  let vipExpireAt = prev && prev.id === raw.id ? prev.vipExpireAt : 0;

  if (Array.isArray(entitlements)) {
    const vip = entitlements.find((e) => e.entitlementKey === 'vip' && e.status === 'active');
    if (vip) {
      if (!vip.expiresAt) {
        vipActive = true;
        vipExpireAt = Date.UTC(2099, 11, 31);
      } else {
        const expMs = Date.parse(vip.expiresAt);
        vipActive = Number.isFinite(expMs) && expMs > Date.now();
        vipExpireAt = Number.isFinite(expMs) ? expMs : 0;
      }
    } else {
      vipActive = false;
      vipExpireAt = 0;
    }
  }

  const avatarUrl =
    raw.avatarUrl || (raw.avatarKey ? `/api/v1/media/${raw.avatarKey}` : '');
  const createdMs =
    typeof raw.createdAt === 'number'
      ? raw.createdAt
      : raw.createdAt
        ? Date.parse(raw.createdAt) || Date.now()
        : Date.now();

  return {
    id: raw.id,
    email: raw.email,
    nickname: raw.nickname || '',
    avatarUrl,
    role: 'user',
    status: raw.status === 'active' ? 'active' : 'disabled',
    vipActive,
    vipExpireAt,
    createdAt: createdMs,
  };
}

async function tryRefreshSession(baseUrlOverride?: string): Promise<boolean> {
  const rt = getRefreshToken();
  if (!rt) return false;
  const base = (baseUrlOverride ?? getCloudServerUrl()).replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}${ISSH_API_PREFIX}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: rt }),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { accessToken?: string; refreshToken?: string };
    if (data.accessToken) {
      setCloudToken(data.accessToken);
      if (data.refreshToken) setRefreshToken(data.refreshToken);
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

async function cloudFetch<T>(
  path: string,
  options: RequestInit = {},
  baseUrlOverride?: string,
  allowRefresh = true
): Promise<T> {
  const base = (baseUrlOverride ?? getCloudServerUrl()).replace(/\/+$/, '');
  const token = getCloudToken();
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  let res: Response;
  try {
    res = await fetch(`${base}${path}`, { ...options, headers });
  } catch {
    throw new CloudApiError(0, 'NETWORK_ERROR', `无法连接到服务器 (${base})`);
  }

  if (res.status === 401 && allowRefresh && getRefreshToken()) {
    const refreshed = await tryRefreshSession(baseUrlOverride);
    if (refreshed) {
      return cloudFetch<T>(path, options, baseUrlOverride, false);
    }
  }

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // ignore
  }
  if (!res.ok) {
    throw new CloudApiError(
      res.status,
      String(json.code ?? json.error ?? 'HTTP_ERROR'),
      String(json.message ?? `请求失败 (HTTP ${res.status})`)
    );
  }
  return json as T;
}

export async function sendEmailCode(
  email: string,
  purpose: 'register' | 'reset_pwd',
  serverUrl?: string
): Promise<{ expireMinutes: number }> {
  const mappedPurpose = purpose === 'reset_pwd' ? 'reset_password' : 'register';
  const res = await cloudFetch<{ expiresIn?: number }>(
    `${ISSH_API_PREFIX}/auth/send-code`,
    { method: 'POST', body: JSON.stringify({ email, purpose: mappedPurpose }) },
    serverUrl,
    false
  );
  return { expireMinutes: Math.max(1, Math.round((res.expiresIn ?? 600) / 60)) };
}

export async function registerAccount(
  payload: { email: string; password: string; code: string; nickname?: string },
  serverUrl?: string
): Promise<{ token: string; user: CloudUser }> {
  const authVerifier = await deriveAuthVerifier(payload.email, payload.password);
  const res = await cloudFetch<{
    accessToken: string;
    refreshToken?: string;
    user: RawServerUser;
  }>(
    `${ISSH_API_PREFIX}/auth/register`,
    {
      method: 'POST',
      body: JSON.stringify({
        email: payload.email,
        code: payload.code,
        nickname: payload.nickname,
        password: authVerifier,
      }),
    },
    serverUrl,
    false
  );
  if (serverUrl) setCloudServerUrl(serverUrl);
  setCloudToken(res.accessToken);
  if (res.refreshToken) setRefreshToken(res.refreshToken);
  const user = mapServerUser(res.user, []);
  setCachedCloudUser(user);
  await initVaultFromLoginPassword(user.id, payload.password);
  ensureVaultDek(user.id);
  return { token: res.accessToken, user };
}

export async function loginAccount(
  email: string,
  password: string,
  serverUrl?: string
): Promise<{ token: string; user: CloudUser }> {
  const authVerifier = await deriveAuthVerifier(email, password);
  const res = await cloudFetch<{
    accessToken: string;
    refreshToken?: string;
    user: RawServerUser;
  }>(
    `${ISSH_API_PREFIX}/auth/login`,
    { method: 'POST', body: JSON.stringify({ email, password: authVerifier }) },
    serverUrl,
    false
  );
  if (serverUrl) setCloudServerUrl(serverUrl);
  setCloudToken(res.accessToken);
  if (res.refreshToken) setRefreshToken(res.refreshToken);

  // Fetch /me to hydrate live VIP entitlements
  const user = await fetchMe().catch(() => {
    const fallback = mapServerUser(res.user);
    setCachedCloudUser(fallback);
    return fallback;
  });
  await initVaultFromLoginPassword(user.id, password);
  return { token: res.accessToken, user };
}

export async function resetPasswordAccount(
  payload: { email: string; code: string; newPassword: string },
  serverUrl?: string
): Promise<void> {
  const newVerifier = await deriveAuthVerifier(payload.email, payload.newPassword);
  await cloudFetch(
    `${ISSH_API_PREFIX}/auth/reset-password`,
    {
      method: 'POST',
      body: JSON.stringify({
        email: payload.email,
        code: payload.code,
        newPassword: newVerifier,
      }),
    },
    serverUrl,
    false
  );
}

export async function fetchMe(): Promise<CloudUser> {
  const res = await cloudFetch<{
    user: RawServerUser;
    entitlements?: RawEntitlement[];
  }>(`${ISSH_API_PREFIX}/me`);
  const user = mapServerUser(res.user, res.entitlements ?? []);
  setCachedCloudUser(user);
  return user;
}

export async function updateNickname(nickname: string): Promise<CloudUser> {
  await cloudFetch(`${ISSH_API_PREFIX}/me`, {
    method: 'PUT',
    body: JSON.stringify({ nickname }),
  });
  return fetchMe();
}

export async function uploadUserAvatar(file: File): Promise<CloudUser> {
  const fd = new FormData();
  fd.append('avatar', file);
  await cloudFetch(`${ISSH_API_PREFIX}/me/avatar`, {
    method: 'POST',
    body: fd,
  });
  return fetchMe();
}

export async function changeUserPassword(
  oldPassword: string,
  newPassword: string
): Promise<CloudUser> {
  const cachedUser = getCachedCloudUser();
  const email = cachedUser?.email ?? '';
  const oldVerifier = email ? await deriveAuthVerifier(email, oldPassword) : oldPassword;
  const newVerifier = email ? await deriveAuthVerifier(email, newPassword) : newPassword;
  await cloudFetch(`${ISSH_API_PREFIX}/me/change-password`, {
    method: 'POST',
    body: JSON.stringify({
      oldPassword: oldVerifier,
      newPassword: newVerifier,
    }),
  });
  // Server bumps token_version on password change; re-authenticate cleanly with new verifier
  if (email) {
    const loginRes = await loginAccount(email, newPassword);
    await rewrapVaultWithNewPassword(loginRes.user.id, newPassword);
    return loginRes.user;
  }
  const u = await fetchMe();
  await rewrapVaultWithNewPassword(u.id, newPassword);
  return u;
}

export async function redeemVipCode(
  code: string
): Promise<{ durationDays: number; vipExpireAt: number; user: CloudUser }> {
  await cloudFetch(`${ISSH_API_PREFIX}/license/redeem`, {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
  const user = await fetchMe();
  return {
    durationDays: 0,
    vipExpireAt: user.vipExpireAt,
    user,
  };
}

export function logoutCloudAccount() {
  const rt = getRefreshToken();
  if (rt && getCloudToken()) {
    void cloudFetch(`${ISSH_API_PREFIX}/auth/logout`, {
      method: 'POST',
      body: JSON.stringify({ refreshToken: rt }),
    }).catch(() => {});
  }
  setCloudToken('');
  setRefreshToken('');
  setCachedCloudUser(null);
  clearLocalE2eeVault();
}

function getActiveE2eeVault(ensureDek = false): LocalE2eeVault | null {
  const user = getCachedCloudUser();
  if (!user) return null;
  return ensureDek ? ensureVaultDek(user.id) : loadLocalE2eeVault(user.id);
}

export async function fetchSyncHeartbeat(): Promise<SyncHeartbeatResponse> {
  const res = await cloudFetch<{
    vipActive: boolean;
    hasCloudProfile: boolean;
    profileVersion: number;
    threadsMaxVersion: number;
  }>(`${ISSH_API_PREFIX}/ext/sync/heartbeat`);
  const cached = getCachedCloudUser();
  return {
    vipActive: res.vipActive,
    vipExpireAt: cached?.vipExpireAt ?? 0,
    hasCloudProfile: res.hasCloudProfile,
    profileVersion: res.profileVersion,
    threadsMaxVersion: res.threadsMaxVersion,
  };
}

export async function pullCloudProfile(): Promise<{
  exists: boolean;
  version: number;
  profile: IsshUserProfileBundle | null;
}> {
  const res = await cloudFetch<{
    exists: boolean;
    version: number;
    profile: unknown;
  }>(`${ISSH_API_PREFIX}/ext/sync/profile`);
  const decrypted = res.exists
    ? decryptCloudProfile(res.profile, getActiveE2eeVault(false))
    : null;
  return {
    exists: res.exists,
    version: res.version,
    profile: decrypted,
  };
}

export async function pushCloudProfile(
  profile: IsshUserProfileBundle
): Promise<{ version: number; updatedAt: number }> {
  const vault = getActiveE2eeVault(true);
  const payload = vault ? encryptCloudProfile(profile, vault) : profile;
  const res = await cloudFetch<{ version: number }>(`${ISSH_API_PREFIX}/ext/sync/profile`, {
    method: 'PUT',
    body: JSON.stringify({
      encryptionMode: 'server_v2',
      profile: payload,
    }),
  });
  return { version: res.version, updatedAt: Date.now() };
}

export async function pullCloudThreads(
  sinceVersion: number
): Promise<{ maxVersion: number; threads: CloudThreadEnvelope[] }> {
  const res = await cloudFetch<{
    maxVersion: number;
    threads: Array<{
      threadId: string;
      version?: number;
      deleted: boolean;
      updatedAt?: string | number;
      payload?: unknown;
    }>;
  }>(`${ISSH_API_PREFIX}/ext/sync/threads?sinceVersion=${sinceVersion}`);
  const vault = getActiveE2eeVault(false);
  const threads: CloudThreadEnvelope[] = (res.threads ?? []).map((t) => {
    const updatedMs =
      typeof t.updatedAt === 'number'
        ? t.updatedAt
        : t.updatedAt
          ? Date.parse(t.updatedAt) || Date.now()
          : Date.now();
    const rawData = t.payload;
    if (t.deleted || !rawData) {
      return { threadId: t.threadId, version: t.version, deleted: t.deleted, updatedAt: updatedMs };
    }
    return {
      threadId: t.threadId,
      version: t.version,
      deleted: t.deleted,
      updatedAt: updatedMs,
      data: decryptThreadData(t.threadId, rawData, vault),
    };
  });
  return { maxVersion: res.maxVersion, threads };
}

export async function pushCloudThreads(
  threads: CloudThreadEnvelope[]
): Promise<{ maxVersion: number }> {
  const vault = getActiveE2eeVault(true);
  const outbound = threads.map((t) => ({
    threadId: t.threadId,
    kind: 'chat',
    encryptionMode: 'server_v2',
    deleted: t.deleted,
    payload:
      t.deleted || !t.data
        ? null
        : vault
          ? encryptThreadData(t.threadId, t.data, vault)
          : t.data,
  }));
  return cloudFetch(`${ISSH_API_PREFIX}/ext/sync/threads`, {
    method: 'POST',
    body: JSON.stringify({ threads: outbound }),
  });
}
