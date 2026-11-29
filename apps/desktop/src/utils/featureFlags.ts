export interface FeatureFlags {
  commandInput: boolean;
  metrics: boolean;
  fileManager: boolean;
}

export const FEATURE_FLAGS_KEY = 'issh.feature_flags.v1';

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  commandInput: true,
  metrics: true,
  fileManager: true,
};

export function readFeatureFlags(): FeatureFlags {
  try {
    const raw = localStorage.getItem(FEATURE_FLAGS_KEY);
    if (!raw) return { ...DEFAULT_FEATURE_FLAGS };
    const parsed = JSON.parse(raw) as Partial<FeatureFlags>;
    return {
      commandInput: parsed.commandInput ?? true,
      metrics: parsed.metrics ?? true,
      fileManager: parsed.fileManager ?? true,
    };
  } catch {
    return { ...DEFAULT_FEATURE_FLAGS };
  }
}

export function writeFeatureFlags(
  next: FeatureFlags,
  options: { notifySync?: boolean } = {}
) {
  const { notifySync = true } = options;
  localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify(next));
  if (notifySync) {
    window.dispatchEvent(new CustomEvent('issh-profile-local-changed'));
  }
}
