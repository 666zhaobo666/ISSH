import type { SshKey } from '@issh/core';

export type SshKeyAlgorithm = 'ed25519' | 'rsa-4096';

function encodeUint32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

function encodeString(data: Uint8Array): Uint8Array {
  const len = encodeUint32(data.length);
  const out = new Uint8Array(4 + data.length);
  out.set(len, 0);
  out.set(data, 4);
  return out;
}

/** RFC 4251 §5 SSH mpint encoding (unsigned big-endian integer). */
function encodeMpint(raw: Uint8Array): Uint8Array {
  let start = 0;
  while (start < raw.length && raw[start] === 0) start += 1;
  const trimmed = raw.slice(start);
  if (trimmed.length === 0) return encodeUint32(0);
  if ((trimmed[0] & 0x80) !== 0) {
    const padded = new Uint8Array(trimmed.length + 1);
    padded[0] = 0;
    padded.set(trimmed, 1);
    return encodeString(padded);
  }
  return encodeString(trimmed);
}

function base64UrlToBytes(b64url: string): Uint8Array {
  let b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4 !== 0) b64 += '=';
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function wrapPem(base64: string, label: string): string {
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 70) {
    lines.push(base64.slice(i, i + 70));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function buildOpenSshEnvelope(publicBlob: Uint8Array, privateSection: Uint8Array): string {
  let padLen = 8 - (privateSection.length % 8);
  if (padLen === 0) padLen = 8;
  const padding = new Uint8Array(padLen);
  for (let i = 0; i < padLen; i += 1) padding[i] = i + 1;
  const privateBlob = concatBytes(privateSection, padding);

  const magic = new TextEncoder().encode('openssh-key-v1');
  const none = new TextEncoder().encode('none');
  const empty = new Uint8Array(0);
  const outer = concatBytes(
    concatBytes(magic, new Uint8Array([0])),
    encodeString(none), // ciphername
    encodeString(none), // kdfname
    encodeString(empty), // kdfoptions
    encodeUint32(1), // number of keys
    encodeString(publicBlob),
    encodeString(privateBlob)
  );
  return wrapPem(bytesToBase64(outer), 'OPENSSH PRIVATE KEY');
}

function normalizePubComment(comment?: string): string {
  return (comment ?? '').replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Generate an Ed25519 SSH keypair in the browser/WebView (via WebCrypto),
 * encoded in the standard OpenSSH format (public line + "OPENSSH PRIVATE KEY" PEM).
 */
export async function generateEd25519Key(
  name: string,
  comment?: string
): Promise<SshKey> {
  let keyPair: CryptoKeyPair;
  try {
    keyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' } as unknown as EcKeyGenParams,
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
  } catch {
    throw new Error('当前环境不支持 Ed25519 密钥生成，请切换为 RSA-4096 尝试');
  }

  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const privDer = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  if (privDer.length < 32) throw new Error('私钥导出失败');
  // RFC 8410 Ed25519 PKCS#8: the private key seed is the trailing 32-byte OCTET STRING
  const seed = privDer.slice(-32);

  const keyType = new TextEncoder().encode('ssh-ed25519');
  const publicBlob = concatBytes(encodeString(keyType), encodeString(pubRaw));

  const cleanComment = normalizePubComment(comment);
  const checkInt = crypto.getRandomValues(new Uint8Array(4));
  const privKeyBytes = concatBytes(seed, pubRaw); // 64 bytes: seed || public
  const section = concatBytes(
    checkInt,
    checkInt,
    encodeString(keyType),
    encodeString(pubRaw),
    encodeString(privKeyBytes),
    encodeString(new TextEncoder().encode(cleanComment))
  );

  const privateKey = buildOpenSshEnvelope(publicBlob, section);
  const pubBase = `ssh-ed25519 ${bytesToBase64(publicBlob)}`;
  const publicKey = cleanComment ? `${pubBase} ${cleanComment}` : pubBase;

  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: name.trim() || cleanComment || 'Ed25519 密钥',
    privateKey,
    publicKey,
    passphrase: undefined,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Generate an RSA-4096 SSH keypair in the browser/WebView (via WebCrypto),
 * encoded in the standard OpenSSH format (compatible with legacy servers/switches & older WebViews).
 */
export async function generateRsa4096Key(
  name: string,
  comment?: string
): Promise<SshKey> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 4096,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify']
  );

  const jwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  if (!jwk.n || !jwk.e || !jwk.d || !jwk.p || !jwk.q || !jwk.qi) {
    throw new Error('RSA 私钥导出失败');
  }

  const n = base64UrlToBytes(jwk.n);
  const e = base64UrlToBytes(jwk.e);
  const d = base64UrlToBytes(jwk.d);
  const iqmp = base64UrlToBytes(jwk.qi);
  const p = base64UrlToBytes(jwk.p);
  const q = base64UrlToBytes(jwk.q);

  const keyType = new TextEncoder().encode('ssh-rsa');
  const publicBlob = concatBytes(
    encodeString(keyType),
    encodeMpint(e),
    encodeMpint(n)
  );

  const cleanComment = normalizePubComment(comment);
  const checkInt = crypto.getRandomValues(new Uint8Array(4));
  const section = concatBytes(
    checkInt,
    checkInt,
    encodeString(keyType),
    encodeMpint(n),
    encodeMpint(e),
    encodeMpint(d),
    encodeMpint(iqmp),
    encodeMpint(p),
    encodeMpint(q),
    encodeString(new TextEncoder().encode(cleanComment))
  );

  const privateKey = buildOpenSshEnvelope(publicBlob, section);
  const pubBase = `ssh-rsa ${bytesToBase64(publicBlob)}`;
  const publicKey = cleanComment ? `${pubBase} ${cleanComment}` : pubBase;

  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: name.trim() || cleanComment || 'RSA-4096 密钥',
    privateKey,
    publicKey,
    passphrase: undefined,
    createdAt: now,
    updatedAt: now,
  };
}

export async function generateSshKey(
  name: string,
  algorithm: SshKeyAlgorithm = 'ed25519',
  comment?: string
): Promise<SshKey> {
  return algorithm === 'rsa-4096'
    ? generateRsa4096Key(name, comment)
    : generateEd25519Key(name, comment);
}
