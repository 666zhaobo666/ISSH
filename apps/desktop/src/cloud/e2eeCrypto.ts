import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { argon2idAsync } from '@noble/hashes/argon2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { IsshUserProfileBundle } from '../ai/profileBundle';

/**
 * Automatic Zero-Config End-to-End Encryption (E2EE) for ISSH Cloud Sync & Local Backups.
 *
 * Audited open-source primitives (@noble/hashes + @noble/ciphers):
 * - KDF: Argon2id (m=19456 KiB, t=2, p=1, dkLen=32)
 * - AEAD: XChaCha20-Poly1305 (256-bit key, 192-bit random nonce, 128-bit Poly1305 tag + AAD)
 *
 * Automatic key flow (zero extra password, zero recovery key UX):
 * 1. On login/register, client derives KEK = Argon2id(loginPassword, accountSalt(userId)).
 *    Neither the KEK nor the plaintext DEK is ever transmitted to the server.
 * 2. A random 256-bit DEK is generated once and wrapped by KEK into `header.wrappedKey`.
 * 3. Any new device logging in with the same account & password automatically derives the
 *    exact same KEK, unwraps DEK from the cloud profile header, and decrypts all data silently.
 * 4. Changing login password automatically re-wraps the existing DEK with the new KEK.
 */

export interface E2eeKdfParams {
  t: number;
  m: number;
  p: number;
}

export interface E2eeKeyHeader {
  version: 1;
  kdf: 'argon2id';
  kdfParams: E2eeKdfParams;
  salt: string;
  wrappedKeyNonce: string;
  wrappedKey: string;
  keyId: string;
}

export interface EncryptedCloudProfileEnvelope {
  __isshE2ee: 1;
  alg: 'xchacha20-poly1305';
  header: E2eeKeyHeader;
  nonce: string;
  ciphertext: string;
}

export interface EncryptedThreadDataEnvelope {
  __isshE2ee: 1;
  alg: 'xchacha20-poly1305';
  keyId: string;
  nonce: string;
  ciphertext: string;
}

export interface EncryptedProfileExportFile {
  __isshE2eeExport: 1;
  alg: 'xchacha20-poly1305';
  kdf: 'argon2id';
  kdfParams: E2eeKdfParams;
  salt: string;
  nonce: string;
  ciphertext: string;
  exportedAt: number;
}

export interface LocalE2eeVault {
  userId: string;
  kekB64: string;
  dekB64?: string;
  header?: E2eeKeyHeader;
}

export class E2eeAuthRequiredError extends Error {
  constructor(message = '需要重新登录账号以解密云端同步数据') {
    super(message);
    this.name = 'E2eeAuthRequiredError';
  }
}

const DEFAULT_KDF_PARAMS: E2eeKdfParams = {
  t: 2,
  m: 19456, // 19 MiB (OWASP Argon2id minimum; ~150-300ms on mobile & desktop)
  p: 1,
};

const E2EE_VAULT_KEY = 'issh.cloud.e2ee_vault.v1';
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  crypto.getRandomValues(out);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function computeKeyId(dek: Uint8Array): string {
  return bytesToHex(sha256(dek).subarray(0, 8));
}

function deriveAccountSalt(userId: string): Uint8Array {
  return sha256(textEncoder.encode(`issh-e2ee-v1:account-salt:${userId}`)).subarray(0, 16);
}

/**
 * Derives a domain-separated client authentication verifier ("v1:<64 hex>") from (email, password)
 * using Argon2id, so the raw login password is never transmitted over the network.
 * Length is 67 bytes (safely under bcrypt's 72-byte limit) and cryptographically independent
 * from the E2EE KEK (which uses a separate domain & per-userId salt).
 */
export async function deriveAuthVerifier(
  email: string,
  password: string
): Promise<string> {
  const normalizedEmail = email.trim().toLowerCase();
  const salt = sha256(
    textEncoder.encode(`issh-auth-v1:salt:${normalizedEmail}`)
  ).subarray(0, 16);
  const digest = await argon2idAsync(textEncoder.encode(password), salt, {
    t: DEFAULT_KDF_PARAMS.t,
    m: DEFAULT_KDF_PARAMS.m,
    p: DEFAULT_KDF_PARAMS.p,
    dkLen: 32,
  });
  return `v1:${bytesToHex(digest)}`;
}

async function deriveKek(
  password: string,
  salt: Uint8Array,
  params: E2eeKdfParams = DEFAULT_KDF_PARAMS
): Promise<Uint8Array> {
  return argon2idAsync(textEncoder.encode(password), salt, {
    t: params.t,
    m: params.m,
    p: params.p,
    dkLen: 32,
  });
}

function aeadEncrypt(
  key: Uint8Array,
  plaintext: Uint8Array,
  aadLabel: string
): { nonce: Uint8Array; ciphertext: Uint8Array } {
  const nonce = randomBytes(24);
  const ciphertext = xchacha20poly1305(key, nonce, textEncoder.encode(aadLabel)).encrypt(plaintext);
  return { nonce, ciphertext };
}

function aeadDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  aadLabel: string
): Uint8Array {
  return xchacha20poly1305(key, nonce, textEncoder.encode(aadLabel)).decrypt(ciphertext);
}

function wrapDek(dek: Uint8Array, kek: Uint8Array, salt: Uint8Array): E2eeKeyHeader {
  const keyId = computeKeyId(dek);
  const { nonce, ciphertext } = aeadEncrypt(kek, dek, `issh-e2ee-v1:wrap:${keyId}`);
  return {
    version: 1,
    kdf: 'argon2id',
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: bytesToBase64(salt),
    wrappedKeyNonce: bytesToBase64(nonce),
    wrappedKey: bytesToBase64(ciphertext),
    keyId,
  };
}

// ============================================================================
// Local Vault Persistence (cleared automatically on logout)
// ============================================================================

export function loadLocalE2eeVault(userId?: string): LocalE2eeVault | null {
  try {
    const raw = localStorage.getItem(E2EE_VAULT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalE2eeVault;
    if (!parsed?.userId || !parsed?.kekB64) return null;
    if (userId && parsed.userId !== userId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveLocalE2eeVault(vault: LocalE2eeVault): void {
  localStorage.setItem(E2EE_VAULT_KEY, JSON.stringify(vault));
}

export function clearLocalE2eeVault(): void {
  localStorage.removeItem(E2EE_VAULT_KEY);
}

/**
 * Called automatically on login/register: derives account KEK from the user's login password.
 */
export async function initVaultFromLoginPassword(
  userId: string,
  loginPassword: string
): Promise<LocalE2eeVault> {
  const salt = deriveAccountSalt(userId);
  const kek = await deriveKek(loginPassword, salt, DEFAULT_KDF_PARAMS);
  const existing = loadLocalE2eeVault(userId);
  const vault: LocalE2eeVault = {
    userId,
    kekB64: bytesToBase64(kek),
    // Keep existing DEK only if same user; otherwise fresh unwrap happens on first cloud pull
    dekB64: existing?.dekB64,
    header: existing?.header,
  };
  saveLocalE2eeVault(vault);
  return vault;
}

/**
 * Ensures the active user's vault has a DEK ready for encryption (mints one on first encrypted push).
 */
export function ensureVaultDek(userId: string): LocalE2eeVault | null {
  const vault = loadLocalE2eeVault(userId);
  if (!vault) return null;
  if (vault.dekB64 && vault.header) return vault;

  const dek = randomBytes(32);
  const kek = base64ToBytes(vault.kekB64);
  const salt = deriveAccountSalt(userId);
  const header = wrapDek(dek, kek, salt);
  const ready: LocalE2eeVault = {
    userId,
    kekB64: vault.kekB64,
    dekB64: bytesToBase64(dek),
    header,
  };
  saveLocalE2eeVault(ready);
  return ready;
}

/**
 * Called automatically when the user changes their login password:
 * re-wraps the existing DEK with the new KEK so all cloud data stays intact across devices.
 */
export async function rewrapVaultWithNewPassword(
  userId: string,
  newLoginPassword: string
): Promise<LocalE2eeVault> {
  const salt = deriveAccountSalt(userId);
  const newKek = await deriveKek(newLoginPassword, salt, DEFAULT_KDF_PARAMS);
  const existing = loadLocalE2eeVault(userId);
  const dek = existing?.dekB64 ? base64ToBytes(existing.dekB64) : randomBytes(32);
  const header = wrapDek(dek, newKek, salt);
  const updated: LocalE2eeVault = {
    userId,
    kekB64: bytesToBase64(newKek),
    dekB64: bytesToBase64(dek),
    header,
  };
  saveLocalE2eeVault(updated);
  return updated;
}

// ============================================================================
// Type Guards
// ============================================================================

export function isEncryptedProfileEnvelope(
  value: unknown
): value is EncryptedCloudProfileEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.__isshE2ee === 1 &&
    v.alg === 'xchacha20-poly1305' &&
    typeof v.nonce === 'string' &&
    typeof v.ciphertext === 'string' &&
    Boolean(v.header && typeof v.header === 'object')
  );
}

export function isEncryptedThreadEnvelope(
  value: unknown
): value is EncryptedThreadDataEnvelope {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.__isshE2ee === 1 &&
    v.alg === 'xchacha20-poly1305' &&
    typeof v.keyId === 'string' &&
    typeof v.nonce === 'string' &&
    typeof v.ciphertext === 'string'
  );
}

export function isEncryptedExportFile(
  value: unknown
): value is EncryptedProfileExportFile {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.__isshE2eeExport === 1 &&
    v.alg === 'xchacha20-poly1305' &&
    typeof v.salt === 'string' &&
    typeof v.nonce === 'string' &&
    typeof v.ciphertext === 'string'
  );
}

// ============================================================================
// Automatic Cloud Profile & Thread Encrypt / Decrypt
// ============================================================================

function unwrapDekFromHeader(
  vault: LocalE2eeVault,
  header: E2eeKeyHeader
): LocalE2eeVault {
  const kek = base64ToBytes(vault.kekB64);
  let dek: Uint8Array;
  try {
    dek = aeadDecrypt(
      kek,
      base64ToBytes(header.wrappedKeyNonce),
      base64ToBytes(header.wrappedKey),
      `issh-e2ee-v1:wrap:${header.keyId}`
    );
  } catch {
    throw new E2eeAuthRequiredError('云端加密密钥不匹配，请重新登录账号');
  }
  if (dek.length !== 32 || computeKeyId(dek) !== header.keyId) {
    throw new E2eeAuthRequiredError('云端加密密钥校验失败，请重新登录账号');
  }
  const unlocked: LocalE2eeVault = {
    userId: vault.userId,
    kekB64: vault.kekB64,
    dekB64: bytesToBase64(dek),
    header,
  };
  saveLocalE2eeVault(unlocked);
  return unlocked;
}

export function encryptCloudProfile(
  profile: IsshUserProfileBundle,
  vault: LocalE2eeVault
): EncryptedCloudProfileEnvelope {
  if (!vault.dekB64 || !vault.header) {
    throw new E2eeAuthRequiredError();
  }
  const dek = base64ToBytes(vault.dekB64);
  const plain = textEncoder.encode(JSON.stringify(profile));
  const { nonce, ciphertext } = aeadEncrypt(
    dek,
    plain,
    `issh-e2ee-v1:profile:${vault.header.keyId}`
  );
  return {
    __isshE2ee: 1,
    alg: 'xchacha20-poly1305',
    header: vault.header,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

export function decryptCloudProfile(
  rawProfile: unknown,
  vault: LocalE2eeVault | null
): IsshUserProfileBundle | null {
  if (!rawProfile) return null;
  if (!isEncryptedProfileEnvelope(rawProfile)) {
    return rawProfile as IsshUserProfileBundle;
  }
  if (!vault) {
    throw new E2eeAuthRequiredError();
  }

  let activeVault = vault;
  if (!activeVault.dekB64 || activeVault.header?.keyId !== rawProfile.header.keyId) {
    activeVault = unwrapDekFromHeader(activeVault, rawProfile.header);
  } else if (activeVault.header?.wrappedKey !== rawProfile.header.wrappedKey) {
    activeVault = { ...activeVault, header: rawProfile.header };
    saveLocalE2eeVault(activeVault);
  }

  const dek = base64ToBytes(activeVault.dekB64!);
  try {
    const plainBytes = aeadDecrypt(
      dek,
      base64ToBytes(rawProfile.nonce),
      base64ToBytes(rawProfile.ciphertext),
      `issh-e2ee-v1:profile:${rawProfile.header.keyId}`
    );
    return JSON.parse(textDecoder.decode(plainBytes)) as IsshUserProfileBundle;
  } catch {
    throw new E2eeAuthRequiredError('云端配置解密失败，请重新登录账号');
  }
}

export function encryptThreadData(
  threadId: string,
  data: unknown,
  vault: LocalE2eeVault
): EncryptedThreadDataEnvelope {
  if (!vault.dekB64 || !vault.header) {
    throw new E2eeAuthRequiredError();
  }
  const dek = base64ToBytes(vault.dekB64);
  const plain = textEncoder.encode(JSON.stringify(data));
  const { nonce, ciphertext } = aeadEncrypt(
    dek,
    plain,
    `issh-e2ee-v1:thread:${vault.header.keyId}:${threadId}`
  );
  return {
    __isshE2ee: 1,
    alg: 'xchacha20-poly1305',
    keyId: vault.header.keyId,
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
  };
}

export function decryptThreadData(
  threadId: string,
  rawData: unknown,
  vault: LocalE2eeVault | null
): unknown {
  if (!rawData || !isEncryptedThreadEnvelope(rawData)) {
    return rawData;
  }
  if (!vault?.dekB64 || vault.header?.keyId !== rawData.keyId) {
    throw new E2eeAuthRequiredError();
  }
  const dek = base64ToBytes(vault.dekB64);
  try {
    const plainBytes = aeadDecrypt(
      dek,
      base64ToBytes(rawData.nonce),
      base64ToBytes(rawData.ciphertext),
      `issh-e2ee-v1:thread:${rawData.keyId}:${threadId}`
    );
    return JSON.parse(textDecoder.decode(plainBytes)) as unknown;
  } catch {
    throw new E2eeAuthRequiredError('云端 AI 对话解密失败，请重新登录账号');
  }
}

// ============================================================================
// Encrypted Local Backup Export / Import (.enc.json)
// ============================================================================

export async function encryptProfileExport(
  bundle: IsshUserProfileBundle,
  passphrase: string
): Promise<EncryptedProfileExportFile> {
  const trimmed = passphrase.trim();
  if (trimmed.length < 4) {
    throw new Error('备份加密密码至少需要 4 位字符');
  }
  const salt = randomBytes(16);
  const key = await deriveKek(trimmed, salt, DEFAULT_KDF_PARAMS);
  const plain = textEncoder.encode(JSON.stringify(bundle));
  const { nonce, ciphertext } = aeadEncrypt(key, plain, 'issh-e2ee-v1:export');
  return {
    __isshE2eeExport: 1,
    alg: 'xchacha20-poly1305',
    kdf: 'argon2id',
    kdfParams: { ...DEFAULT_KDF_PARAMS },
    salt: bytesToBase64(salt),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(ciphertext),
    exportedAt: Date.now(),
  };
}

export async function decryptProfileExport(
  envelope: EncryptedProfileExportFile,
  passphrase: string
): Promise<IsshUserProfileBundle> {
  const salt = base64ToBytes(envelope.salt);
  const key = await deriveKek(passphrase.trim(), salt, envelope.kdfParams);
  let plainBytes: Uint8Array;
  try {
    plainBytes = aeadDecrypt(
      key,
      base64ToBytes(envelope.nonce),
      base64ToBytes(envelope.ciphertext),
      'issh-e2ee-v1:export'
    );
  } catch {
    throw new Error('备份密码错误或文件已损坏，无法解密');
  }
  return JSON.parse(textDecoder.decode(plainBytes)) as IsshUserProfileBundle;
}
