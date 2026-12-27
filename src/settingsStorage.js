import { setItemEvictingCosmetics } from "./utils/storage.js";

const STORAGE_KEYS = {
  controls: 'settings.controls',
  audio: 'settings.audio',
  display: 'settings.display',
  gameplay: 'settings.gameplay',
  jokerIntroHidden: 'settings.jokerIntroHidden',
};

export const DEFAULT_CONTROLS_SETTINGS = {
  driving: {
    Gas: 'KeyW',
    'Brake/Reverse': 'KeyS',
    'Steer Left': 'KeyA',
    'Steer Right': 'KeyD',
    Handbrake: 'Space',
    'Use Nitro': 'KeyQ',
    'Reset Truck': 'KeyR',
    'Cycle Camera': 'KeyC',
    'Toggle Debug': 'Backslash',
    'Toggle Photo Mode': 'KeyP',
    'Zoom In': 'Equal',
    'Zoom Out': 'Minus',
  },
  // Non-keybinding driving preferences.
  drivingOptions: {
    separateHandbrake: false, // false: both brake keys brake and slide the truck
  },
  editor: {
    'Move Forward': 'W',
    'Move Backward': 'S',
    'Move Left': 'D',
    'Move Right': 'A',
    'Zoom Out': '_',
    'Zoom In': '=',
    'Rotate Left': 'Q',
    'Rotate Right': 'E',
    'Fast Move(hold)': 'Shift',
    Delete: 'Backspace',
    Duplicate: 'Ctrl + D',
    Undo: 'Ctrl + Z',
    Redo: 'Ctrl + Shift + Z',
    'Add Feature': 'Space',
    'Toggle Snap': 'G',
    'Snap Size': 'Shift + G',
  },
  // Non-keybinding editor preferences.
  editorOptions: {
    invertZoomScroll: false,
  },
};

export const DEFAULT_AUDIO_SETTINGS = {
  engine: 80,
  effects: 80,
  music: 0,
};

export const DEFAULT_DISPLAY_SETTINGS = {
  shadow: 'medium',
  checkpointArrow: true,
  aiTruckShadows: true,
  treeDetail: 'high',
};

export const DEFAULT_GAMEPLAY_SETTINGS = {
  rubberBand: 'medium',
  minimap: true,
  cameraShake: true,
  preferredView: 'fixed',
};

function deepClone(value) {
  return JSON.parse(JSON.stringify(value));
}

function readStorageObject(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeControlsSettings(candidate) {
  return {
    driving: {
      ...DEFAULT_CONTROLS_SETTINGS.driving,
      ...(candidate?.driving || {}),
    },
    drivingOptions: {
      separateHandbrake: Boolean(
        candidate?.drivingOptions?.separateHandbrake
        ?? DEFAULT_CONTROLS_SETTINGS.drivingOptions.separateHandbrake
      ),
    },
    editor: {
      ...DEFAULT_CONTROLS_SETTINGS.editor,
      ...(candidate?.editor || {}),
    },
    editorOptions: {
      ...DEFAULT_CONTROLS_SETTINGS.editorOptions,
      ...(candidate?.editorOptions || {}),
      invertZoomScroll: Boolean(
        candidate?.editorOptions?.invertZoomScroll
        ?? DEFAULT_CONTROLS_SETTINGS.editorOptions.invertZoomScroll
      ),
    },
  };
}

function normalizeAudioSettings(candidate) {
  return {
    engine: clamp(candidate?.engine ?? DEFAULT_AUDIO_SETTINGS.engine, 0, 100),
    effects: clamp(candidate?.effects ?? DEFAULT_AUDIO_SETTINGS.effects, 0, 100),
    music: clamp(candidate?.music ?? DEFAULT_AUDIO_SETTINGS.music, 0, 100),
  };
}

function normalizeDisplaySettings(candidate) {
  const shadow = candidate?.shadow;
  const validShadow = shadow === 'off' || shadow === 'low' || shadow === 'medium' || shadow === 'high';

  return {
    shadow: validShadow ? shadow : DEFAULT_DISPLAY_SETTINGS.shadow,
    checkpointArrow: candidate?.checkpointArrow === undefined
      ? DEFAULT_DISPLAY_SETTINGS.checkpointArrow
      : Boolean(candidate.checkpointArrow),
    aiTruckShadows: candidate?.aiTruckShadows === undefined
      ? DEFAULT_DISPLAY_SETTINGS.aiTruckShadows
      : Boolean(candidate.aiTruckShadows),
    treeDetail: candidate?.treeDetail === 'low' || candidate?.treeDetail === 'high'
      ? candidate.treeDetail
      : DEFAULT_DISPLAY_SETTINGS.treeDetail,
  };
}

function normalizeGameplaySettings(candidate) {
  const rubberBand = candidate?.rubberBand;
  const preferredView = candidate?.preferredView;
  const validRubberBand = rubberBand === 'off' || rubberBand === 'low' || rubberBand === 'medium' || rubberBand === 'high';
  const validView = preferredView === 'fixed' || preferredView === 'isometric'
    || preferredView === 'chase' || preferredView === 'chase-low';

  return {
    rubberBand: validRubberBand ? rubberBand : DEFAULT_GAMEPLAY_SETTINGS.rubberBand,
    minimap: candidate?.minimap === undefined
      ? DEFAULT_GAMEPLAY_SETTINGS.minimap
      : Boolean(candidate.minimap),
    cameraShake: candidate?.cameraShake === undefined
      ? DEFAULT_GAMEPLAY_SETTINGS.cameraShake
      : Boolean(candidate.cameraShake),
    preferredView: validView ? preferredView : DEFAULT_GAMEPLAY_SETTINGS.preferredView,
  };
}

function writeStorageObject(key, value) {
  setItemEvictingCosmetics(key, JSON.stringify(value));
}

export function loadControlsSettings() {
  return normalizeControlsSettings(readStorageObject(STORAGE_KEYS.controls));
}

export function saveControlsSettings(value) {
  const normalized = normalizeControlsSettings(value);
  writeStorageObject(STORAGE_KEYS.controls, normalized);

  // Broadcast so live systems (e.g. the editor camera) can react immediately.
  window.dispatchEvent(new CustomEvent('offroad:controls-settings-changed', {
    detail: normalized,
  }));
}

export function loadAudioSettings() {
  return normalizeAudioSettings(readStorageObject(STORAGE_KEYS.audio));
}

export function saveAudioSettings(value) {
  const normalized = normalizeAudioSettings(value);
  writeStorageObject(STORAGE_KEYS.audio, normalized);

  // Broadcast so live systems (e.g. AudioManager) can react immediately.
  window.dispatchEvent(new CustomEvent('offroad:audio-settings-changed', {
    detail: normalized,
  }));
}

export function loadDisplaySettings() {
  return normalizeDisplaySettings(readStorageObject(STORAGE_KEYS.display));
}

export function saveDisplaySettings(value) {
  const normalized = normalizeDisplaySettings(value);
  writeStorageObject(STORAGE_KEYS.display, normalized);

  window.dispatchEvent(new CustomEvent('offroad:display-settings-changed', {
    detail: normalized,
  }));
}

export function loadGameplaySettings() {
  return normalizeGameplaySettings(readStorageObject(STORAGE_KEYS.gameplay));
}

export function saveGameplaySettings(value) {
  const normalized = normalizeGameplaySettings(value);
  writeStorageObject(STORAGE_KEYS.gameplay, normalized);

  window.dispatchEvent(new CustomEvent('offroad:gameplay-settings-changed', {
    detail: normalized,
  }));
}

/** Whether the player ticked "don't show again" on the joker explainer. */
export function isJokerIntroHidden() {
  try {
    return localStorage.getItem(STORAGE_KEYS.jokerIntroHidden) === 'true';
  } catch {
    return false;
  }
}

export function hideJokerIntro() {
  try {
    setItemEvictingCosmetics(STORAGE_KEYS.jokerIntroHidden, 'true');
  } catch (e) {
    // Never hold up the race over this; the explainer just shows again.
    console.warn("[settings] couldn't save the joker explainer preference", e);
  }
}

export function getDefaultControlsSettings() {
  return deepClone(DEFAULT_CONTROLS_SETTINGS);
}

export function initializeSettingsStorage() {
  const controls = loadControlsSettings();
  const audio = loadAudioSettings();
  const display = loadDisplaySettings();
  const gameplay = loadGameplaySettings();

  saveControlsSettings(controls);
  saveAudioSettings(audio);
  saveDisplaySettings(display);
  saveGameplaySettings(gameplay);

  return { controls, audio, display, gameplay };
}
