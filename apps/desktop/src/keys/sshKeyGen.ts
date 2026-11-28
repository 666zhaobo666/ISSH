import type { SshKey } from '@issh/core';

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

/**
 * Generate an Ed25519 SSH keypair in the browser/WebView (via WebCrypto),
 * encoded in the standard OpenSSH format (public line + "OPENSSH PRIVATE KEY" PEM).
 */
export async function generateEd25519Key(name: string): Promise<SshKey> {
  let keyPair: CryptoKeyPair;
  try {
    keyPair = (await crypto.subtle.generateKey(
      { name: 'Ed25519' } as unknown as EcKeyGenParams,
      true,
      ['sign', 'verify']
    )) as CryptoKeyPair;
  } catch {
    throw new Error('当前环境不支持 Ed25519 密钥生成（需要较新版本的浏览器/WebView）');
  }

  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const privDer = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keyPair.privateKey));
  if (privDer.length < 32) throw new Error('私钥导出失败');
  // RFC 8410 Ed25519 PKCS#8: the private key seed is the trailing 32-byte OCTET STRING
  const seed = privDer.slice(-32);

  const keyType = new TextEncoder().encode('ssh-ed25519');
  const publicBlob = concatBytes(encodeString(keyType), encodeString(pubRaw));

  // --- private key section (cipher "none") ---
  const checkInt = crypto.getRandomValues(new Uint8Array(4));
  const privKeyBytes = concatBytes(seed, pubRaw); // 64 bytes: seed || public
  const section = concatBytes(
    checkInt,
    checkInt,
    encodeString(keyType),
    encodeString(pubRaw),
    encodeString(privKeyBytes),
    encodeString(new TextEncoder().encode(''))
  );
  // Pad to 8-byte block boundary with sequential bytes 1,2,3,...
  let padLen = 8 - (section.length % 8);
  if (padLen === 0) padLen = 8;
  const padding = new Uint8Array(padLen);
  for (let i = 0; i < padLen; i += 1) padding[i] = i + 1;
  const privateBlob = concatBytes(section, padding);

  // --- outer "openssh-key-v1" envelope ---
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

  const privateKey = wrapPem(bytesToBase64(outer), 'OPENSSH PRIVATE KEY');
  const publicKey = `ssh-ed25519 ${bytesToBase64(publicBlob)}`;

  const now = Date.now();
  return {
    id: crypto.randomUUID(),
    name: name.trim() || 'Ed25519 密钥',
    privateKey,
    publicKey,
    passphrase: undefined,
    createdAt: now,
    updatedAt: now,
  };
}
