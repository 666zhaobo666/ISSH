import { useEffect, useState } from 'react';
import type { HostConfig, SshKey } from '@issh/core';

export const SSH_KEYS_KEY = 'issh.ssh_keys.v1';
export const SSH_KEYS_UPDATED_EVENT = 'issh-ssh-keys-updated';

export function readSshKeys(): SshKey[] {
  try {
    const raw = localStorage.getItem(SSH_KEYS_KEY);
    return raw ? (JSON.parse(raw) as SshKey[]) : [];
  } catch {
    return [];
  }
}

export function writeSshKeys(
  keys: SshKey[],
  options: { notifySync?: boolean } = {}
) {
  const { notifySync = true } = options;
  const serialized = JSON.stringify(keys);
  localStorage.setItem(SSH_KEYS_KEY, serialized);
  window.dispatchEvent(new CustomEvent(SSH_KEYS_UPDATED_EVENT));
  if (notifySync) {
    // Trigger unified profile sync push (matches PROFILE_LOCAL_CHANGED_EVENT in syncEngine;
    // kept as a literal to avoid a circular import).
    window.dispatchEvent(new CustomEvent('issh-profile-local-changed'));
  }
  try {
    window.dispatchEvent(
      new StorageEvent('storage', { key: SSH_KEYS_KEY, newValue: serialized })
    );
  } catch {
    // Some WebViews restrict synthetic StorageEvent; the CustomEvent above covers same-window sync
  }
}

export function addSshKey(key: SshKey): SshKey[] {
  const keys = readSshKeys();
  const next = [key, ...keys];
  writeSshKeys(next);
  return next;
}

export function updateSshKey(id: string, patch: Partial<SshKey>): SshKey[] {
  const keys = readSshKeys();
  const next = keys.map((k) =>
    k.id === id ? { ...k, ...patch, updatedAt: Date.now() } : k
  );
  writeSshKeys(next);
  return next;
}

export function deleteSshKey(id: string): SshKey[] {
  const keys = readSshKeys();
  const next = keys.filter((k) => k.id !== id);
  writeSshKeys(next);
  return next;
}

/** Look up a managed key by id (may be undefined if deleted). */
export function findSshKey(id: string): SshKey | undefined {
  return readSshKeys().find((k) => k.id === id);
}

/** Resolve a host's `managedKey` auth to inline `privateKey` right before connecting. */
export function resolveHostForConnect(host: HostConfig): HostConfig {
  if (host.auth.type !== 'managedKey') return host;
  const key = findSshKey(host.auth.keyId);
  if (!key) {
    throw new Error('受管密钥不存在或已被删除，请编辑主机重新选择');
  }
  return {
    ...host,
    auth: {
      type: 'privateKey',
      privateKey: key.privateKey,
      passphrase: key.passphrase,
    },
  };
}

/** React hook that stays in sync with the key vault across components. */
export function useSshKeys(): SshKey[] {
  const [keys, setKeys] = useState<SshKey[]>(readSshKeys);
  useEffect(() => {
    const refresh = () => setKeys(readSshKeys());
    window.addEventListener(SSH_KEYS_UPDATED_EVENT, refresh);
    window.addEventListener('storage', refresh);
    return () => {
      window.removeEventListener(SSH_KEYS_UPDATED_EVENT, refresh);
      window.removeEventListener('storage', refresh);
    };
  }, []);
  return keys;
}
