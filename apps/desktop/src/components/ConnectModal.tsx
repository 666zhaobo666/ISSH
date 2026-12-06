import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { isTauriRuntime } from '../transport/runtime';
import {
  hasWebSerialSupport,
  listWebSerialPorts,
  requestWebSerialPort,
} from '../transport/webSerial';
import {
  ChevronDown,
  FileKey2,
  KeyRound,
  Plus,
  RefreshCw,
  Save,
  Upload,
  X,
} from 'lucide-react';
import type { AuthMethod, HostConfig, HostProtocol, SshKey, StreamDeviceInfo } from '@issh/core';
import {
  fetchStreamDevices,
  getLocalDisplayCapabilities,
  getStreamHostInfo,
  streamPresenceHub,
  type LocalDisplayCapabilities,
} from '../transport/streamClient';
import { JellySegmented } from './JellyControls';
import { CustomSelect } from './CustomSelect';
import {
  COUNTRY_OPTIONS,
  CountryFlagSvg,
  OS_OPTIONS,
  OsBrandSvg,
} from './HostBadges';
import { BadgePickerModal, type BadgePickerOption } from './BadgePickerModal';
import { addSshKey, readSshKeys, resolveHostForConnect, useSshKeys } from '../keys/sshKeyStore';
import { appTransport } from '../transport';
import { KeyPickerModal } from './KeyPickerModal';

interface ConnectModalProps {
  open: boolean;
  editingHost?: HostConfig | null;
  existingGroups: string[];
  allHosts?: HostConfig[];
  onClose: () => void;
  onSaveHost: (host: HostConfig, connectNow: boolean) => void;
}

export function ConnectModal({
  open,
  editingHost,
  existingGroups,
  allHosts = [],
  onClose,
  onSaveHost,
}: ConnectModalProps) {
  const [name, setName] = useState('');
  const [protocol, setProtocol] = useState<HostProtocol>('ssh');
  const [group, setGroup] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [osType, setOsType] = useState('');
  const [countryCode, setCountryCode] = useState('');
  const [jumpHostId, setJumpHostId] = useState('');
  const [rdpDomain, setRdpDomain] = useState('');
  const [rdpResolution, setRdpResolution] = useState('auto');
  const [rdpScaleMode, setRdpScaleMode] = useState<'auto' | '100'>('auto');
  const [rdpColorDepth, setRdpColorDepth] = useState<16 | 24 | 32>(32);
  const [rdpAudioPlayback, setRdpAudioPlayback] = useState<'local' | 'remote' | 'none'>('local');
  const [rdpClipboard, setRdpClipboard] = useState(true);
  const [rdpUploadDir, setRdpUploadDir] = useState('');
  const [rdpSwapMouseButtons, setRdpSwapMouseButtons] = useState(false);
  const [rdpHideToolbar, setRdpHideToolbar] = useState(false);
  const [rdpEnableH264, setRdpEnableH264] = useState(true);
  const [rdpTlsOnly, setRdpTlsOnly] = useState(false);
  const [rdpStandardSecurity, setRdpStandardSecurity] = useState(false);
  const [rdpWallpaper, setRdpWallpaper] = useState(true);
  const [rdpFontSmoothing, setRdpFontSmoothing] = useState(true);
  const [rdpComposition, setRdpComposition] = useState(false);
  const [rdpFullWindowDrag, setRdpFullWindowDrag] = useState(false);
  const [rdpMenuAnimations, setRdpMenuAnimations] = useState(false);
  const [rdpTheming, setRdpTheming] = useState(true);
  const [rdpCursorShadow, setRdpCursorShadow] = useState(true);
  // Stream (P2P high-refresh remote) config
  const [streamDeviceId, setStreamDeviceId] = useState('');
  const [streamAccessCode, setStreamAccessCode] = useState('');
  const [streamTargetFps, setStreamTargetFps] = useState<number>(60);
  const [localDisplayCaps, setLocalDisplayCaps] = useState<LocalDisplayCapabilities | null>(null);

  useEffect(() => {
    if (!open) return;
    void getLocalDisplayCapabilities()
      .then(setLocalDisplayCaps)
      .catch(() => {});
  }, [open]);
  const [streamBitrateMbps, setStreamBitrateMbps] = useState<number>(15);
  const [streamHideToolbar, setStreamHideToolbar] = useState(true);
  const [streamDevices, setStreamDevices] = useState<StreamDeviceInfo[]>([]);
  const [localDeviceId, setLocalDeviceId] = useState('');
  const [loadingStreamDevices, setLoadingStreamDevices] = useState(false);
  const [serialPortName, setSerialPortName] = useState('COM1');
  const [serialBaudRate, setSerialBaudRate] = useState(115200);
  const [serialDataBits, setSerialDataBits] = useState<5 | 6 | 7 | 8>(8);
  const [serialStopBits, setSerialStopBits] = useState<1 | 2>(1);
  const [serialParity, setSerialParity] = useState<'none' | 'odd' | 'even'>('none');
  const [serialFlowControl, setSerialFlowControl] = useState<'none' | 'rtscts' | 'xonxoff'>('none');
  const [availableSerialPorts, setAvailableSerialPorts] = useState<string[]>([]);
  const [osPickerOpen, setOsPickerOpen] = useState(false);
  const [countryPickerOpen, setCountryPickerOpen] = useState(false);
  const [host, setHost] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('root');
  const [authType, setAuthType] = useState<
    'auto' | 'password' | 'privateKey' | 'agent' | 'keyboardInteractive'
  >('password');
  const [keySource, setKeySource] = useState<'manual' | 'managed'>('manual');
  const [keyPickerOpen, setKeyPickerOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [selectedKeyId, setSelectedKeyId] = useState('');
  const [keyFileName, setKeyFileName] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [testingConn, setTestingConn] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [draggingKey, setDraggingKey] = useState(false);
  const keyFileInputRef = useRef<HTMLInputElement>(null);
  const sshKeys = useSshKeys();
  const selectedKey = sshKeys.find((k) => k.id === selectedKeyId);

  useEffect(() => {
    if (!open || authType !== 'privateKey' || !isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (cancelled) return;
        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          setDraggingKey(true);
        } else if (event.payload.type === 'leave') {
          setDraggingKey(false);
        } else if (event.payload.type === 'drop') {
          setDraggingKey(false);
          const firstPath = event.payload.paths?.[0];
          if (!firstPath) return;
          setKeyError(null);
          try {
            const content = await invoke<string>('read_local_text_file', {
              path: firstPath,
            });
            setPrivateKey(content.replace(/\r\n?/g, '\n').trim());
            const namePart = firstPath.split(/[/\\]/).pop() ?? firstPath;
            setKeyFileName(namePart);
          } catch (err) {
            setKeyError(err instanceof Error ? err.message : String(err));
          }
        }
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [open, authType]);

  const refreshSerialPorts = () => {
    if (isTauriRuntime()) {
      void invoke<string[]>('serial_list_ports')
        .then((ports) => {
          setAvailableSerialPorts(ports);
          if (ports.length > 0 && (!serialPortName || serialPortName === 'COM1')) {
            setSerialPortName(ports[0]);
          }
        })
        .catch(() => {});
      return;
    }
    if (hasWebSerialSupport()) {
      void listWebSerialPorts().then((ports) => {
        setAvailableSerialPorts(ports);
        if (ports.length > 0 && (!serialPortName || serialPortName === 'COM1')) {
          setSerialPortName(ports[0]);
        }
      });
    }
  };

  const handleRequestWebSerial = async () => {
    try {
      const { selected, ports } = await requestWebSerialPort();
      setAvailableSerialPorts(ports);
      if (selected) setSerialPortName(selected);
    } catch {
      // user cancelled browser picker
    }
  };

  useEffect(() => {
    if (open && protocol === 'serial') {
      refreshSerialPorts();
    }
  }, [open, protocol]);

  useEffect(() => {
    if (!open) return;
    setTestResult(null);
    setTestingConn(false);
    if (editingHost) {
      setName(editingHost.name);
      setProtocol(editingHost.protocol ?? 'ssh');
      setGroup(editingHost.group ?? '');
      setTagsInput((editingHost.tags ?? []).join(', '));
      setOsType(editingHost.osType ?? '');
      setCountryCode(editingHost.countryCode ?? '');
      setJumpHostId(editingHost.jumpHostId ?? '');
      setHost(editingHost.host);
      setPort(String(editingHost.port));
      setUsername(editingHost.username);
      setRdpDomain(editingHost.rdp?.domain ?? '');
      setRdpResolution(editingHost.rdp?.resolution ?? 'auto');
      setRdpScaleMode(editingHost.rdp?.scaleMode === '100' ? '100' : 'auto');
      setRdpColorDepth(
        editingHost.rdp?.colorDepth === 16 || editingHost.rdp?.colorDepth === 24
          ? editingHost.rdp.colorDepth
          : 32
      );
      setRdpAudioPlayback(editingHost.rdp?.audioPlayback ?? 'local');
      setRdpClipboard(editingHost.rdp?.clipboard ?? true);
      setRdpUploadDir(editingHost.rdp?.uploadDir ?? '');
      setRdpSwapMouseButtons(editingHost.rdp?.swapMouseButtons ?? false);
      setRdpHideToolbar(editingHost.rdp?.hideToolbar ?? false);
      setRdpEnableH264(editingHost.rdp?.enableH264 ?? true);
      setRdpTlsOnly(editingHost.rdp?.tlsOnly ?? false);
      setRdpStandardSecurity(editingHost.rdp?.standardSecurity ?? false);
      setRdpWallpaper(editingHost.rdp?.wallpaper ?? true);
      setRdpFontSmoothing(editingHost.rdp?.fontSmoothing ?? true);
      setRdpComposition(editingHost.rdp?.composition ?? false);
      setRdpFullWindowDrag(editingHost.rdp?.fullWindowDrag ?? false);
      setRdpMenuAnimations(editingHost.rdp?.menuAnimations ?? false);
      setRdpTheming(editingHost.rdp?.theming ?? true);
      setRdpCursorShadow(editingHost.rdp?.cursorShadow ?? true);
      setStreamDeviceId(editingHost.stream?.deviceId ?? (editingHost.protocol === 'stream' ? editingHost.host : ''));
      setStreamAccessCode(editingHost.stream?.accessCode ?? '');
      setStreamTargetFps(editingHost.stream?.targetFps ?? 60);
      setStreamBitrateMbps(editingHost.stream?.maxBitrateMbps ?? 15);
      setStreamHideToolbar(editingHost.stream?.hideToolbar ?? true);
      if (editingHost.serial) {
        setSerialPortName(editingHost.serial.portName);
        setSerialBaudRate(editingHost.serial.baudRate);
        setSerialDataBits(editingHost.serial.dataBits ?? 8);
        setSerialStopBits(editingHost.serial.stopBits ?? 1);
        setSerialParity(editingHost.serial.parity ?? 'none');
      }
      if (editingHost.auth.type === 'privateKey') {
        setAuthType('privateKey');
        setKeySource('manual');
        setPrivateKey(editingHost.auth.privateKey);
        setPassphrase(editingHost.auth.passphrase ?? '');
        setPassword('');
        setSelectedKeyId('');
      } else if (editingHost.auth.type === 'managedKey') {
        setAuthType('privateKey');
        setKeySource('managed');
        setSelectedKeyId(editingHost.auth.keyId);
        setPassword('');
        setPrivateKey('');
        setPassphrase('');
      } else if (editingHost.auth.type === 'auto') {
        setAuthType('auto');
        setKeySource('manual');
        setPassword(editingHost.auth.password ?? '');
        setPrivateKey('');
        setPassphrase('');
        setSelectedKeyId('');
      } else if (editingHost.auth.type === 'agent') {
        setAuthType('agent');
        setKeySource('manual');
        setPassword('');
        setPrivateKey('');
        setPassphrase('');
        setSelectedKeyId('');
      } else if (editingHost.auth.type === 'keyboardInteractive') {
        setAuthType('keyboardInteractive');
        setKeySource('manual');
        setPassword('');
        setPrivateKey('');
        setPassphrase('');
        setSelectedKeyId('');
      } else {
        setAuthType('password');
        setKeySource('manual');
        setPassword(editingHost.auth.type === 'password' ? editingHost.auth.password : '');
        setPrivateKey('');
        setPassphrase('');
        setSelectedKeyId('');
      }
    } else {
      setName('');
      setGroup('');
      setTagsInput('');
      setOsType('');
      setCountryCode('');
      setHost('');
      setPort('22');
      setUsername('root');
      setAuthType('password');
      setKeySource('manual');
      setPassword('');
      setPrivateKey('');
      setPassphrase('');
      setSelectedKeyId('');
      setKeyFileName(null);
      setKeyError(null);
      setRdpDomain('');
      setRdpResolution('auto');
      setRdpScaleMode('auto');
      setRdpColorDepth(32);
      setRdpAudioPlayback('local');
      setRdpClipboard(true);
      setRdpUploadDir('');
      setRdpSwapMouseButtons(false);
      setRdpHideToolbar(false);
      setRdpEnableH264(true);
      setRdpTlsOnly(false);
      setRdpStandardSecurity(false);
      setRdpWallpaper(true);
      setRdpFontSmoothing(true);
      setRdpComposition(false);
      setRdpFullWindowDrag(false);
      setRdpMenuAnimations(false);
      setRdpTheming(true);
      setRdpCursorShadow(true);
      setStreamDeviceId('');
      setStreamAccessCode('');
      setStreamTargetFps(60);
      setStreamBitrateMbps(15);
      setStreamHideToolbar(true);
    }
  }, [open, editingHost]);

  useEffect(() => {
    if (!open || protocol !== 'stream') return;
    const snap = streamPresenceHub.getSnapshot();
    if (snap.devices.length > 0) setStreamDevices(snap.devices);
    const unsub = streamPresenceHub.subscribe((devs) => {
      setStreamDevices(devs);
    });
    void getStreamHostInfo()
      .then((info) => {
        if (info.supported && info.deviceId) setLocalDeviceId(info.deviceId);
      })
      .catch(() => {});
    setLoadingStreamDevices(true);
    void fetchStreamDevices()
      .then((devs) => setStreamDevices(devs))
      .catch(() => {})
      .finally(() => setLoadingStreamDevices(false));
    return unsub;
  }, [open, protocol]);

  if (!open) return null;

  const buildConfig = (): HostConfig => {
    const normalizedKey = privateKey.replace(/\r\n?/g, '\n').trim();
    const auth: AuthMethod =
      authType === 'auto'
        ? { type: 'auto', password: password || undefined }
        : authType === 'agent'
          ? { type: 'agent' }
          : authType === 'keyboardInteractive'
            ? { type: 'keyboardInteractive' }
            : authType === 'password'
              ? { type: 'password', password }
              : keySource === 'managed' && selectedKeyId
                ? { type: 'managedKey', keyId: selectedKeyId }
                : {
                    type: 'privateKey',
                    privateKey: normalizedKey,
                    passphrase: passphrase || undefined,
                  };

    const tags = tagsInput
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);

    const now = Date.now();
    if (protocol === 'stream') {
      const devId = streamDeviceId.trim();
      return {
        id: editingHost?.id ?? crypto.randomUUID(),
        name: name.trim() || devId || '串流主机',
        protocol: 'stream',
        osType: osType || 'windows',
        countryCode: countryCode || undefined,
        group: group.trim() || undefined,
        tags: tags.length > 0 ? Array.from(new Set(tags)) : undefined,
        host: devId,
        port: 0,
        username: 'stream',
        auth: { type: 'password', password: '' },
        stream: {
          deviceId: devId,
          accessCode: streamAccessCode.trim() || undefined,
          targetFps: streamTargetFps,
          maxBitrateMbps: streamBitrateMbps,
          codec: 'h264',
          audio: true,
          hideToolbar: streamHideToolbar,
        },
        createdAt: editingHost?.createdAt ?? now,
        updatedAt: now,
      };
    }

    if (protocol === 'serial') {
      const pName = serialPortName.trim() || 'COM1';
      return {
        id: editingHost?.id ?? crypto.randomUUID(),
        name: name.trim() || `${pName} (${serialBaudRate})`,
        protocol: 'serial',
        osType: osType || 'serial',
        group: group.trim() || undefined,
        tags: tags.length > 0 ? Array.from(new Set(tags)) : undefined,
        host: pName,
        port: serialBaudRate,
        username: 'serial',
        auth: { type: 'password', password: '' },
        serial: {
          portName: pName,
          baudRate: serialBaudRate,
          dataBits: serialDataBits,
          stopBits: serialStopBits,
          parity: serialParity,
        },
        createdAt: editingHost?.createdAt ?? now,
        updatedAt: now,
      };
    }

    return {
      id: editingHost?.id ?? crypto.randomUUID(),
      name:
        name.trim() ||
        (protocol === 'telnet' ? `telnet://${host.trim()}` : `${username}@${host}`),
      protocol,
      group: group.trim() || undefined,
      tags: tags.length > 0 ? Array.from(new Set(tags)) : undefined,
      osType: osType || undefined,
      countryCode: countryCode || undefined,
      host: host.trim(),
      port:
        Number(port) ||
        (protocol === 'telnet' ? 23 : protocol === 'rdp' ? 3389 : 22),
      username:
        protocol === 'telnet'
          ? username.trim() || 'telnet'
          : protocol === 'rdp'
            ? username.trim() || 'Administrator'
            : username.trim(),
      auth:
        protocol === 'telnet'
          ? { type: 'password', password: '' }
          : protocol === 'rdp'
            ? { type: 'password', password }
            : auth,
      rdp:
        protocol === 'rdp'
          ? {
              domain: rdpDomain.trim() || undefined,
              resolution: rdpResolution || 'auto',
              scaleMode: rdpScaleMode,
              colorDepth: rdpColorDepth,
              audioPlayback: rdpAudioPlayback,
              clipboard: rdpClipboard,
              uploadDir: rdpUploadDir.trim() || undefined,
              swapMouseButtons: rdpSwapMouseButtons || undefined,
              hideToolbar: rdpHideToolbar || undefined,
              enableH264: rdpEnableH264,
              tlsOnly: rdpTlsOnly || undefined,
              standardSecurity: rdpStandardSecurity || undefined,
              wallpaper: rdpWallpaper,
              fontSmoothing: rdpFontSmoothing,
              composition: rdpComposition,
              fullWindowDrag: rdpFullWindowDrag,
              menuAnimations: rdpMenuAnimations,
              theming: rdpTheming,
              cursorShadow: rdpCursorShadow,
            }
          : undefined,
      jumpHostId: protocol === 'ssh' ? jumpHostId || undefined : undefined,
      enableOsc7Hook: protocol === 'ssh',
      createdAt: editingHost?.createdAt ?? now,
      updatedAt: now,
    };
  };

  const autoAddManualKey = () => {
    const content = privateKey.replace(/\r\n?/g, '\n').trim();
    if (!content) return;
    const existing = readSshKeys();
    if (existing.some((k) => k.privateKey.replace(/\r\n?/g, '\n').trim() === content)) return;
    const now = Date.now();
    addSshKey({
      id: crypto.randomUUID(),
      name: keyFileName || `${name.trim() || username.trim()} 密钥`,
      privateKey: content,
      publicKey: undefined,
      passphrase: passphrase || undefined,
      createdAt: now,
      updatedAt: now,
    });
  };

  const doSave = (connectNow: boolean) => {
    if (protocol === 'stream') {
      if (!streamDeviceId.trim()) return;
      onSaveHost(buildConfig(), connectNow);
      onClose();
      return;
    }
    if (protocol === 'serial') {
      if (!serialPortName.trim()) return;
      onSaveHost(buildConfig(), connectNow);
      onClose();
      return;
    }
    if (!host.trim()) return;
    if (protocol === 'ssh' && !username.trim()) return;
    if (protocol === 'ssh' && authType === 'privateKey' && keySource === 'managed' && !selectedKeyId) {
      setKeyError('请选择一个受管密钥');
      return;
    }
    if (protocol === 'ssh' && authType === 'privateKey' && keySource === 'manual') autoAddManualKey();
    onSaveHost(buildConfig(), connectNow);
    onClose();
  };

  const handleTestConnection = async () => {
    if (protocol === 'stream') {
      if (!streamDeviceId.trim()) {
        setTestResult({ ok: false, message: '请先选择或输入目标设备 ID' });
        return;
      }
      const match = streamDevices.find((d) => d.deviceId === streamDeviceId.trim());
      if (match?.online) {
        setTestResult({
          ok: true,
          message: `设备「${match.name}」当前在线，可立即 P2P 打洞连接`,
        });
      } else {
        setTestResult({
          ok: false,
          message: '设备当前未检测到在线心跳（请确认对方已开机并开启 ISSH 串流被控端）',
        });
      }
      return;
    }
    if (protocol === 'serial') {
      if (!serialPortName.trim()) {
        setTestResult({ ok: false, message: '请先选择或填写串口设备' });
        return;
      }
    } else if (!host.trim()) {
      setTestResult({ ok: false, message: '请先填写主机地址 / IP' });
      return;
    } else if (protocol === 'ssh' && !username.trim()) {
      setTestResult({ ok: false, message: '请先填写用户名' });
      return;
    }

    setTestingConn(true);
    setTestResult(null);
    const t0 = performance.now();
    try {
      const cfg = resolveHostForConnect(buildConfig());
      if (cfg.protocol === 'rdp') {
        if (!isTauriRuntime()) {
          throw new Error('RDP 需要在桌面端或安卓原生 App 中测试');
        }
        await invoke('rdp_test_connection', {
          params: {
            host: cfg.host,
            port: cfg.port || 3389,
            username: cfg.username || 'Administrator',
            password:
              cfg.auth.type === 'password'
                ? cfg.auth.password
                : cfg.auth.type === 'auto'
                  ? cfg.auth.password ?? ''
                  : '',
            domain: cfg.rdp?.domain,
            width: 800,
            height: 600,
            scaleFactor: 100,
            clipboard: false,
          },
        });
      } else {
        const sid = await appTransport.connect(cfg, { cols: 80, rows: 24 });
        void appTransport.disconnect(sid).catch(() => {});
      }
      const ms = Math.max(1, Math.round(performance.now() - t0));
      setTestResult({ ok: true, message: `连接成功 (${ms} ms)` });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingConn(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    doSave(!editingHost);
  };

  const handleSelectKey = (key: SshKey) => {
    setSelectedKeyId(key.id);
    setKeySource('managed');
    setKeyError(null);
    setKeyPickerOpen(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm">
      <form
        onSubmit={handleSubmit}
        className="flex max-h-[90vh] w-full max-w-lg flex-col rounded-xl border border-white/15 bg-[#111827] p-5 shadow-2xl"
      >
        <div className="mb-3 flex shrink-0 items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
            {editingHost ? (
              <Save className="h-4 w-4 text-emerald-400" />
            ) : (
              <Plus className="h-4 w-4 text-emerald-400" />
            )}
            {editingHost ? '编辑主机' : '新建主机'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="jelly-press rounded p-1 text-slate-400 hover:bg-white/10 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Motty-style Protocol Segmented Switcher */}
        <div className="mb-3.5 shrink-0">
          <JellySegmented<HostProtocol>
            value={protocol}
            onChange={(next) => {
              setProtocol(next);
              const defaultPorts = ['22', '23', '3389'];
              if (defaultPorts.includes(port)) {
                if (next === 'telnet') setPort('23');
                else if (next === 'rdp') setPort('3389');
                else if (next === 'ssh') setPort('22');
              }
              if (next === 'rdp' && username === 'root') {
                setUsername('Administrator');
              } else if (next === 'ssh' && username === 'Administrator') {
                setUsername('root');
              }
            }}
            options={[
              { value: 'ssh', label: 'SSH' },
              { value: 'rdp', label: 'RDP' },
              { value: 'stream', label: '串流' },
              { value: 'telnet', label: 'Telnet' },
              { value: 'serial', label: '串口' },
            ]}
          />
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1 text-xs">
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="mb-1 block text-slate-400">主机名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：香港生产机"
                className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-400">所属分组</label>
              <input
                list="issh-group-suggestions"
                value={group}
                onChange={(e) => setGroup(e.target.value)}
                placeholder="例如：生产环境 / 香港"
                className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
              />
              <datalist id="issh-group-suggestions">
                {existingGroups.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-slate-400">标签 (空格或逗号分隔)</label>
            <input
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              placeholder="例如：Debian, Docker, 重要"
              className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label className="mb-1 block text-slate-400">操作系统图标</label>
              <button
                type="button"
                onClick={() => setOsPickerOpen(true)}
                className="flex w-full items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-left text-slate-200 transition hover:border-white/20 focus:border-sky-500"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="h-5 w-5 shrink-0">
                    <OsBrandSvg osType={osType || 'linux'} />
                  </span>
                  <span className="truncate">
                    {OS_OPTIONS.find((o) => o.id === osType)?.label ?? '自动识别'}
                  </span>
                </span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              </button>
            </div>
            <div>
              <label className="mb-1 block text-slate-400">地区 / 国家旗帜</label>
              <button
                type="button"
                onClick={() => setCountryPickerOpen(true)}
                className="flex w-full items-center justify-between gap-2 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-left text-slate-200 transition hover:border-white/20 focus:border-sky-500"
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex h-3.5 w-5 shrink-0 overflow-hidden rounded-[2px] border border-white/15">
                    <CountryFlagSvg code={countryCode} />
                  </span>
                  <span className="truncate">
                    {COUNTRY_OPTIONS.find((c) => c.code === countryCode)?.label ?? '自动识别 / 无'}
                  </span>
                </span>
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              </button>
            </div>
          </div>

          {protocol === 'stream' ? (
            <div className="space-y-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-medium text-slate-300">
                  我的在线 / 已绑定设备（跨公网自动发现）
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void getStreamHostInfo()
      .then((info) => {
        if (info.supported && info.deviceId) setLocalDeviceId(info.deviceId);
      })
      .catch(() => {});
    setLoadingStreamDevices(true);
                    void fetchStreamDevices()
                      .then((devs) => setStreamDevices(devs))
                      .catch(() => {})
                      .finally(() => setLoadingStreamDevices(false));
                  }}
                  className="inline-flex items-center gap-1 text-[11px] text-emerald-400 hover:underline"
                >
                  <RefreshCw className={`h-3 w-3 ${loadingStreamDevices ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>

              {streamDevices.length > 0 ? (
                <div className="max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
                  {streamDevices.map((dev) => {
                    const isSelf = Boolean(localDeviceId) && dev.deviceId === localDeviceId;
                    const selected = streamDeviceId.trim() === dev.deviceId;
                    return (
                      <button
                        key={dev.deviceId}
                        type="button"
                        disabled={isSelf}
                        onClick={() => {
                          if (isSelf) return;
                          setStreamDeviceId(dev.deviceId);
                          if (!name.trim()) setName(dev.name);
                          if (!osType) setOsType(dev.osType || 'windows');
                        }}
                        className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-2 text-left transition ${
                          isSelf
                            ? 'cursor-not-allowed border-white/5 bg-[#090d14]/40 opacity-55'
                            : selected
                              ? 'border-emerald-500/60 bg-emerald-500/10'
                              : 'border-white/10 bg-[#090d14]/70 hover:border-white/20'
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${
                                dev.online ? 'bg-emerald-400' : 'bg-slate-500'
                              }`}
                            />
                            <span className="truncate font-medium text-slate-100">{dev.name}</span>
                            {isSelf && (
                              <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px] text-sky-300">
                                本机（不可连自身）
                              </span>
                            )}
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] ${
                                dev.online
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : 'bg-white/5 text-slate-400'
                              }`}
                            >
                              {dev.online ? '在线' : '离线'}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                            {dev.deviceId}
                            {dev.gpuName ? ` · ${dev.gpuName}` : ''}
                            {dev.width > 0 ? ` · ${dev.width}×${dev.height}` : ''}
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-white/10 bg-[#090d14]/50 px-3 py-2.5 text-[11px] text-slate-400">
                  暂无同账号已注册的串流设备。请在被控电脑的 ISSH 主机页开启「允许本机被串流控制」，或在下方手动输入设备 ID。
                </div>
              )}

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-slate-400">目标设备 ID *</label>
                  <input
                    required
                    value={streamDeviceId}
                    onChange={(e) => setStreamDeviceId(e.target.value)}
                    placeholder="例如：ISSH-A1B2C3D4E5"
                    className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-2 font-mono text-slate-200 outline-none focus:border-emerald-500/60"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">访问密码（跨账号必填，同账号可空）</label>
                  <input
                    type="password"
                    value={streamAccessCode}
                    onChange={(e) => setStreamAccessCode(e.target.value)}
                    placeholder="同账号免密直连"
                    className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label className="mb-1 block text-slate-400">目标帧率</label>
                  <CustomSelect
                    align="left"
                    className="w-full py-2"
                    value={String(streamTargetFps)}
                    onChange={(v) => setStreamTargetFps(Number(v))}
                    options={(() => {
                      const maxHz = localDisplayCaps?.maxRefreshRate ?? 240;
                      const base = new Set<number>([30, 60, 120, 144, 165, 240, 360]);
                      if (localDisplayCaps) {
                        for (const hz of localDisplayCaps.supportedRefreshRates) {
                          if (hz >= 30 && hz <= maxHz) base.add(hz);
                        }
                      }
                      return Array.from(base)
                        .filter((hz) => hz <= maxHz)
                        .sort((a, b) => a - b)
                        .map((hz) => ({
                          value: String(hz),
                          label: hz === maxHz ? `${hz} Hz（本机最高）` : `${hz} Hz`,
                        }));
                    })()}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">码率上限</label>
                  <CustomSelect
                    align="left"
                    className="w-full py-2"
                    value={String(streamBitrateMbps)}
                    onChange={(v) => setStreamBitrateMbps(Number(v))}
                    options={[
                      { value: '8', label: '8 Mbps（移动网络）' },
                      { value: '15', label: '15 Mbps（推荐）' },
                      { value: '30', label: '30 Mbps（高清高刷）' },
                      { value: '50', label: '50 Mbps（原画局域网）' },
                    ]}
                  />
                </div>
              </div>

              <label className="flex cursor-pointer items-center gap-2 text-slate-300">
                <input
                  type="checkbox"
                  checked={streamHideToolbar}
                  onChange={(e) => setStreamHideToolbar(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-emerald-500"
                />
                <span>只显示远程桌面画面（鼠标移至顶部边缘自动呼出工具栏）</span>
              </label>
            </div>
          ) : protocol === 'serial' ? (
            <div className="space-y-3 rounded-xl border border-white/10 bg-white/[0.03] p-3">
              <div className="grid grid-cols-5 gap-2">
                <div className="col-span-3">
                  <label className="mb-1 block text-slate-400">设备</label>
                  <input
                    required
                    value={serialPortName}
                    onChange={(e) => setSerialPortName(e.target.value)}
                    placeholder="COM1 / /dev/ttyUSB0"
                    className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-2 font-mono text-slate-200 outline-none focus:border-emerald-500/60"
                  />
                </div>
                <div className="col-span-2">
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-slate-400">已发现的串口</label>
                    {isTauriRuntime() ? (
                      <button
                        type="button"
                        onClick={refreshSerialPorts}
                        className="inline-flex items-center gap-0.5 text-[10px] text-emerald-400 hover:underline"
                        title="重新扫描本机串口"
                      >
                        <RefreshCw className="h-3 w-3" /> 刷新
                      </button>
                    ) : hasWebSerialSupport() ? (
                      <button
                        type="button"
                        onClick={() => void handleRequestWebSerial()}
                        className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-400 hover:underline"
                        title="请求浏览器串口权限并选择 COM 设备"
                      >
                        + 授权串口
                      </button>
                    ) : null}
                  </div>
                  <CustomSelect
                    align="left"
                    mono
                    className="w-full py-2"
                    value={availableSerialPorts.includes(serialPortName) ? serialPortName : ''}
                    onChange={(v) => {
                      if (v) setSerialPortName(v);
                    }}
                    options={
                      !isTauriRuntime() && !hasWebSerialSupport()
                        ? [{ value: '', label: '浏览器不支持 Web Serial' }]
                        : availableSerialPorts.length === 0
                          ? [
                              {
                                value: '',
                                label: isTauriRuntime()
                                  ? '未检测到串口'
                                  : '点击上方「+ 授权串口」',
                              },
                            ]
                          : [
                              ...(!availableSerialPorts.includes(serialPortName)
                                ? [{ value: '', label: '选择串口...' }]
                                : []),
                              ...availableSerialPorts.map((p) => ({ value: p, label: p })),
                            ]
                    }
                  />
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2">
                <div>
                  <label className="mb-1 block text-slate-400">波特率</label>
                  <CustomSelect
                    align="left"
                    mono
                    className="w-full"
                    value={String(serialBaudRate)}
                    onChange={(v) => setSerialBaudRate(Number(v))}
                    options={[9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600].map(
                      (b) => ({ value: String(b), label: String(b) })
                    )}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">数据位</label>
                  <CustomSelect
                    align="left"
                    mono
                    className="w-full"
                    value={String(serialDataBits)}
                    onChange={(v) => setSerialDataBits(Number(v) as 5 | 6 | 7 | 8)}
                    options={[8, 7, 6, 5].map((n) => ({
                      value: String(n),
                      label: `${n} bit`,
                    }))}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">校验位</label>
                  <CustomSelect
                    align="left"
                    className="w-full"
                    value={serialParity}
                    onChange={(v) => setSerialParity(v as 'none' | 'odd' | 'even')}
                    options={[
                      { value: 'none', label: '无 (N)' },
                      { value: 'odd', label: '奇校验 (O)' },
                      { value: 'even', label: '偶校验 (E)' },
                    ]}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">停止位</label>
                  <CustomSelect
                    align="left"
                    mono
                    className="w-full"
                    value={String(serialStopBits)}
                    onChange={(v) => setSerialStopBits(Number(v) as 1 | 2)}
                    options={[
                      { value: '1', label: '1' },
                      { value: '2', label: '2' },
                    ]}
                  />
                </div>
              </div>

              <div className="flex items-center justify-between pt-0.5">
                <span className="text-slate-400">流控</span>
                <JellySegmented<'none' | 'rtscts' | 'xonxoff'>
                  size="sm"
                  value={serialFlowControl}
                  onChange={setSerialFlowControl}
                  options={[
                    { value: 'none', label: '无' },
                    { value: 'rtscts', label: 'RTS/CTS' },
                    { value: 'xonxoff', label: 'XON/XOFF' },
                  ]}
                />
              </div>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label className="mb-1 block text-slate-400">主机地址 / IP</label>
                  <input
                    required
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="192.168.1.100"
                    className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-400">端口</label>
                  <input
                    required
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                  />
                </div>
              </div>

              {protocol === 'rdp' && (
                <div className="space-y-2.5 rounded-xl border border-white/10 bg-white/[0.03] p-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="mb-1 block text-slate-400">用户名</label>
                      <input
                        required
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        placeholder="Administrator"
                        className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-400">密码</label>
                      <input
                        type="password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        placeholder="登录密码"
                        className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="mb-1 block text-slate-400">域（可选）</label>
                      <input
                        value={rdpDomain}
                        onChange={(e) => setRdpDomain(e.target.value)}
                        placeholder="WORKGROUP"
                        className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-400">远程分辨率</label>
                      <CustomSelect
                        align="left"
                        className="w-full py-2"
                        value={rdpResolution}
                        onChange={setRdpResolution}
                        options={[
                          { value: 'auto', label: '自动（跟随窗口）' },
                          { value: '1280x720', label: '1280 × 720' },
                          { value: '1600x900', label: '1600 × 900' },
                          { value: '1920x1080', label: '1920 × 1080' },
                          { value: '2560x1440', label: '2560 × 1440' },
                          { value: '3840x2160', label: '3840 × 2160' },
                        ].filter((opt) => {
                          if (opt.value === 'auto' || !localDisplayCaps) return true;
                          const [pw, ph] = opt.value.split('x').map(Number);
                          return pw <= localDisplayCaps.maxWidth && ph <= localDisplayCaps.maxHeight;
                        })}
                      />
                    </div>
                  </div>

                  {/* Motty-style Core RDP Feature & Security Switches */}
                  <div>
                    <label className="mb-1 block text-slate-400">
                      远程上传目录（目标电脑上的路径，可选）
                    </label>
                    <input
                      value={rdpUploadDir}
                      onChange={(e) => setRdpUploadDir(e.target.value)}
                      placeholder="例如：C:\Users\Administrator\Desktop 或 shell:desktop"
                      className="w-full rounded-lg border border-white/10 bg-[#090d14] px-3 py-2 font-mono text-slate-200 outline-none focus:border-emerald-500/60"
                    />
                    <p className="mt-1 text-[10px] text-slate-500">
                      仅影响顶栏上传按钮与拖拽上传：会先在远程打开该文件夹再粘贴；留空则粘贴到远程当前焦点位置。直接 Ctrl+V 永远粘贴到你所在位置。本地下载目录请在 RDP 顶栏设置（仅本机生效，不随账号同步）。
                    </p>
                  </div>

                  {/* Motty-style Core RDP Feature & Security Switches */}
                  <div className="space-y-1.5 pt-1">
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpClipboard}
                        onChange={(e) => setRdpClipboard(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>与远程桌面共享剪贴板（含文件拖拽/复制粘贴）</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpHideToolbar}
                        onChange={(e) => setRdpHideToolbar(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>只显示画面（隐藏 RDP 顶栏）</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpEnableH264}
                        onChange={(e) => setRdpEnableH264(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>H.264 视频编码（Media Foundation 低延迟硬解）</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpSwapMouseButtons}
                        onChange={(e) => setRdpSwapMouseButtons(e.target.checked)}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>交换鼠标左右键</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpTlsOnly}
                        onChange={(e) => {
                          setRdpTlsOnly(e.target.checked);
                          if (e.target.checked) setRdpStandardSecurity(false);
                        }}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>使用 TLS（不启用 NLA）</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-200">
                      <input
                        type="checkbox"
                        checked={rdpStandardSecurity}
                        onChange={(e) => {
                          setRdpStandardSecurity(e.target.checked);
                          if (e.target.checked) setRdpTlsOnly(false);
                        }}
                        className="h-3.5 w-3.5 accent-emerald-500"
                      />
                      <span>使用标准 RDP 安全层（不使用 TLS/NLA）</span>
                    </label>
                  </div>

                  {/* 画质与带宽 (Motty-style) */}
                  <div className="space-y-2.5 border-t border-white/10 pt-2.5">
                    <div className="text-[11px] font-medium text-slate-400">画质与带宽</div>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="mb-1 block text-slate-400">色深</label>
                        <CustomSelect
                          align="left"
                          className="w-full py-2"
                          value={String(rdpColorDepth)}
                          onChange={(v) =>
                            setRdpColorDepth(v === '16' ? 16 : v === '24' ? 24 : 32)
                          }
                          options={[
                            { value: '32', label: '32 位色（默认）' },
                            { value: '24', label: '24 位色' },
                            { value: '16', label: '16 位色' },
                          ]}
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-slate-400">扬声器</label>
                        <CustomSelect
                          align="left"
                          className="w-full py-2"
                          value={rdpAudioPlayback}
                          onChange={(v) =>
                            setRdpAudioPlayback(
                              v === 'remote' || v === 'none' ? v : 'local'
                            )
                          }
                          options={[
                            { value: 'local', label: '在此计算机上播放' },
                            { value: 'remote', label: '在远程计算机上播放' },
                            { value: 'none', label: '不播放' },
                          ]}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-400">远程界面缩放</label>
                      <CustomSelect
                        align="left"
                        className="w-full py-2"
                        value={rdpScaleMode}
                        onChange={(v) => setRdpScaleMode(v === '100' ? '100' : 'auto')}
                        options={[
                          { value: 'auto', label: '跟随本机显示器（默认）' },
                          { value: '100', label: '100%' },
                        ]}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 pt-0.5">
                      {(
                        [
                          [rdpWallpaper, setRdpWallpaper, '桌面背景'],
                          [rdpFontSmoothing, setRdpFontSmoothing, '字体平滑'],
                          [rdpComposition, setRdpComposition, '桌面合成'],
                          [rdpFullWindowDrag, setRdpFullWindowDrag, '拖动时显示窗口内容'],
                          [rdpMenuAnimations, setRdpMenuAnimations, '菜单与窗口动画'],
                          [rdpTheming, setRdpTheming, '视觉样式（主题）'],
                          [rdpCursorShadow, setRdpCursorShadow, '指针阴影'],
                        ] as Array<[boolean, (v: boolean) => void, string]>
                      ).map(([val, setter, label]) => (
                        <label
                          key={label}
                          className="flex cursor-pointer items-center gap-2 text-[11.5px] text-slate-200"
                        >
                          <input
                            type="checkbox"
                            checked={val}
                            onChange={(e) => setter(e.target.checked)}
                            className="h-3.5 w-3.5 accent-emerald-500"
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              {protocol === 'ssh' && (
                <>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="mb-1 block text-slate-400">用户名</label>
                      <input
                        required
                        value={username}
                        onChange={(e) => setUsername(e.target.value)}
                        className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-emerald-500/60"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-slate-400">认证方式</label>
                      <CustomSelect
                        align="left"
                        className="w-full py-2"
                        value={authType}
                        onChange={(v) =>
                          setAuthType(
                            v as
                              | 'auto'
                              | 'password'
                              | 'privateKey'
                              | 'agent'
                              | 'keyboardInteractive'
                          )
                        }
                        options={[
                          { value: 'auto', label: '自动' },
                          { value: 'password', label: '密码' },
                          { value: 'privateKey', label: '私钥' },
                          { value: 'agent', label: 'SSH Agent' },
                          { value: 'keyboardInteractive', label: '交互式 / 2FA' },
                        ]}
                      />
                    </div>
                  </div>

                  {authType === 'agent' && (
                    <div className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] text-slate-400">
                      桌面端自动连接 Windows OpenSSH Agent / Pageant 或 macOS/Linux SSH_AUTH_SOCK。
                    </div>
                  )}
                  {authType === 'keyboardInteractive' && (
                    <div className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] text-slate-400">
                      连接时将弹出交互式验证框，支持堡垒机动态口令、Google Authenticator 等 2FA 认证（Win / Android / Web 全端可用）。
                    </div>
                  )}
                </>
              )}
            </>
          )}

          {protocol === 'ssh' && (authType === 'password' || authType === 'auto') ? (
            <div>
              <label className="mb-1 block text-slate-400">
                {authType === 'auto' ? '备用密码 (可选，Agent/默认密钥失败时使用)' : '密码'}
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入 SSH 密码"
                className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
              />
            </div>
          ) : protocol === 'ssh' && authType === 'privateKey' ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setKeySource('manual');
                    keyFileInputRef.current?.click();
                  }}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border py-1.5 transition ${
                    keySource === 'manual'
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                      : 'border-white/10 bg-white/5 text-slate-400'
                  }`}
                >
                  <Upload className="h-3.5 w-3.5" />
                  选择密钥文件
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setKeySource('managed');
                    setKeyPickerOpen(true);
                  }}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg border py-1.5 transition ${
                    keySource === 'managed'
                      ? 'border-sky-500/50 bg-sky-500/15 text-sky-300'
                      : 'border-white/10 bg-white/5 text-slate-400'
                  }`}
                >
                  <FileKey2 className="h-3.5 w-3.5" />
                  选择已有密钥
                </button>
              </div>

              <input
                ref={keyFileInputRef}
                type="file"
                className="hidden"
                onChange={async (e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  setKeyError(null);
                  try {
                    const txt = await f.text();
                    setPrivateKey(txt.replace(/\r\n?/g, '\n').trim());
                    setKeyFileName(f.name);
                    setKeySource('manual');
                  } catch (err) {
                    setKeyError(err instanceof Error ? err.message : String(err));
                  }
                  e.target.value = '';
                }}
              />

              {keySource === 'managed' ? (
                selectedKey ? (
                  <div className="flex items-center gap-2.5 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2.5">
                    <FileKey2 className="h-4 w-4 shrink-0 text-sky-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm text-slate-200">{selectedKey.name}</div>
                      <div className="truncate font-mono text-[11px] text-slate-500">
                        {selectedKey.publicKey
                          ? selectedKey.publicKey.split(' ')[0]
                          : 'OpenSSH 私钥'}
                        {selectedKey.passphrase ? ' · 有密码' : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setKeyPickerOpen(true)}
                      className="shrink-0 rounded border border-white/10 px-2 py-1 text-[11px] text-sky-300 transition hover:bg-white/10"
                    >
                      更换
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setKeyPickerOpen(true)}
                    className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-white/15 px-3 py-3.5 text-xs text-slate-400 transition hover:border-sky-500/50 hover:text-sky-300"
                  >
                    <FileKey2 className="h-3.5 w-3.5" />
                    选择一个受管密钥
                  </button>
                )
              ) : (
                <>
                  {keyFileName && (
                    <div className="flex items-center gap-1.5 rounded bg-emerald-500/15 px-2.5 py-1 text-[11px] text-emerald-300">
                      <FileKey2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">已加载密钥文件：{keyFileName}</span>
                    </div>
                  )}

                  <textarea
                    rows={3}
                    value={privateKey}
                    onChange={(e) => {
                      setPrivateKey(e.target.value);
                      setKeyFileName(null);
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDraggingKey(true);
                    }}
                    onDragLeave={() => setDraggingKey(false)}
                    onDrop={async (e) => {
                      e.preventDefault();
                      setDraggingKey(false);
                      const f = e.dataTransfer.files?.[0];
                      if (!f) return;
                      const txt = await f.text();
                      setPrivateKey(txt.trim());
                      setKeyFileName(f.name);
                    }}
                    placeholder="粘贴 -----BEGIN OPENSSH PRIVATE KEY----- 或直接将密钥文件拖到这里"
                    className={`max-h-48 min-h-[72px] w-full resize-y rounded-lg border bg-white/5 px-3 py-2 font-mono text-[11px] text-slate-200 outline-none transition focus:border-sky-500 ${
                      draggingKey
                        ? 'border-sky-400 ring-2 ring-sky-400/40'
                        : 'border-white/10'
                    }`}
                  />
                  <div>
                    <label className="mb-1 block text-slate-400">私钥密码 (可选)</label>
                    <input
                      type="password"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      className="w-full rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-slate-200 outline-none focus:border-sky-500"
                    />
                  </div>
                </>
              )}

              {keyError && (
                <div className="rounded bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-300">
                  {keyError}
                </div>
              )}
            </div>
          ) : null}

          {protocol === 'ssh' && allHosts.filter((h) => h.id !== editingHost?.id && (!h.protocol || h.protocol === 'ssh')).length > 0 && (
            <div>
              <label className="mb-1 block text-slate-400">跳板机路由 (Jump Host，可选)</label>
              <CustomSelect
                align="left"
                className="w-full py-2"
                value={jumpHostId}
                onChange={setJumpHostId}
                options={[
                  { value: '', label: '直连（不使用跳板机）' },
                  ...allHosts
                    .filter((h) => h.id !== editingHost?.id && (!h.protocol || h.protocol === 'ssh'))
                    .map((h) => ({
                      value: h.id,
                      label: `${h.name} (${h.username}@${h.host}:${h.port})`,
                    })),
                ]}
              />
            </div>
          )}
        </div>

        {testResult && (
          <div
            className={`mt-3 shrink-0 rounded-lg border px-3 py-2 text-[11.5px] ${
              testResult.ok
                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-300'
                : 'border-rose-500/35 bg-rose-500/12 text-rose-300'
            }`}
          >
            {testResult.message}
          </div>
        )}

        <div className="mt-4 flex shrink-0 items-center justify-between gap-2">
          <button
            type="button"
            disabled={testingConn}
            onClick={() => void handleTestConnection()}
            className="jelly-press inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-slate-200 transition hover:bg-white/10 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${testingConn ? 'animate-spin text-emerald-400' : 'text-emerald-400'}`} />
            <span>{testingConn ? '测试中...' : '测试连接'}</span>
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="jelly-press rounded-lg border border-white/10 px-4 py-2 text-xs text-slate-300 hover:bg-white/5"
            >
              取消
            </button>
            {!editingHost && (
              <button
                type="button"
                onClick={() => doSave(false)}
                className="jelly-press rounded-lg border border-white/15 bg-white/5 px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-white/10"
              >
                仅保存
              </button>
            )}
            <button
              type="submit"
              className="jelly-press rounded-lg bg-emerald-500 px-4 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-emerald-400"
            >
              {editingHost ? '保存修改' : '保存并连接'}
            </button>
          </div>
        </div>
      </form>

      {keyPickerOpen && (
        <KeyPickerModal
          keys={sshKeys}
          onSelect={handleSelectKey}
          onClose={() => setKeyPickerOpen(false)}
        />
      )}

      {osPickerOpen && (
        <BadgePickerModal
          title="选择操作系统图标"
          placeholder="搜索系统名，如 Debian / Ubuntu / OpenWrt / 群晖…"
          selectedValue={osType}
          options={OS_OPTIONS.map(
            (o): BadgePickerOption => ({
              value: o.id,
              label: o.label,
              keywords: o.keywords,
              icon: (
                <span className="block h-6 w-6">
                  <OsBrandSvg osType={o.id || 'linux'} />
                </span>
              ),
            })
          )}
          onSelect={(val) => setOsType(val)}
          onClose={() => setOsPickerOpen(false)}
        />
      )}

      {countryPickerOpen && (
        <BadgePickerModal
          title="选择地区 / 国家旗帜"
          placeholder="搜索国家/地区/城市，如 香港 / HK / 日本 / 美国 / 法兰克福…"
          selectedValue={countryCode}
          options={COUNTRY_OPTIONS.map(
            (c): BadgePickerOption => ({
              value: c.code,
              label: c.label,
              keywords: c.keywords,
              icon: (
                <span className="flex h-4 w-6 overflow-hidden rounded-[3px] border border-white/15">
                  <CountryFlagSvg code={c.code} />
                </span>
              ),
            })
          )}
          onSelect={(val) => setCountryCode(val)}
          onClose={() => setCountryPickerOpen(false)}
        />
      )}
    </div>
  );
}
