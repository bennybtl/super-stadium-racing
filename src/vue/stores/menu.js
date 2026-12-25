import { defineStore } from 'pinia';
import { ref, shallowRef } from 'vue';
import { resetPlayerUpgrades, getUpgradeCatalog } from '../../managers/UpgradeStorage.js';
import { resetPlayerProgress, unlockAllProgress, unlockAllTrucks, unlockPack } from '../../managers/ProgressStorage.js';

// ─── Menu store ───────────────────────────────────────────────────────────────
export const useMenuStore = defineStore('menu', () => {
  // UI state — drives MenuOverlay.vue rendering. null = hidden.
  const screen = ref('title');
  const isPaused = ref(false);
  const trackList = ref([]); // [{ key, name }]
  const vehicleList = ref([]); // [{ key, name }]
  const selectedTrack = ref(null);
  const selectedLaps = ref(5);
  const selectedAIDrivers = ref(3);
  const selectedAIVehicleType = ref('random');
  const selectedReverse = ref(false);
  const selectedNight = ref(false);
  const selectedWeather = ref('clear');
  const selectedVehicle = ref('baja');
  const selectedPlayerColor = ref(null);
  // Current gameplay mode: null | 'practice' | 'single race'
  const mode = ref(null);

  // Direction of the next menu transition: 'forward' descends the menu stack,
  // 'back' plays the same slide inverted. Every action that ascends the stack
  // (or dismisses a menu) sets 'back'; MenuOverlay resets it to 'forward' once
  // the transition finishes, so ordinary navigation needs no bookkeeping.
  const navDirection = ref('forward');
  function setNavDirection(dir) { navDirection.value = dir; }

  // True when the current mode has a scene worth showing behind the menus — the
  // attract-mode demo race, or a paused race/editor. The menu backdrops go
  // transparent (scrim only) so it shows through; otherwise they're solid black.
  const liveBackdrop = ref(false);

  // Overlay data (null when not showing)
  const pitData         = ref(null);
  const singleRaceData  = ref(null);
  const championshipData = ref(null); // final podium/standings

  // Championship setup selections
  const champInitials   = ref('');
  const champPackId     = ref(null);
  // Packs currently open for a championship run (grows as packs are unlocked).
  const activePackIds   = ref([]);
  // Remix Championship's per-cup Reverse/Night pick: 'off' | 'on' | 'random'.
  // Resolved to a concrete boolean once, at cup start (see MenuMode.js).
  const champReverseMode = ref('random');
  const champNightMode   = ref('random');
  // ...and its weather: a WEATHERS value or 'random'.
  const champWeather     = ref('clear');
  // True when a saved in-progress cup exists (drives the Resume button).
  const hasActiveChampionship = ref(false);
  const loadingVisible = ref(false);
  const loadingMessage = ref('Loading…');
  // Upgrades state for UI
  const upgrades = ref([]);
  
  // Settings state
  const truckMode = ref(localStorage.getItem('truckMode') || 'arcade');
  // Where the settings screen's Back button should return to — 'start' from
  // the main menu, 'pause' when opened from an in-progress race.
  const settingsReturnScreen = ref('start');

  // Opaque reference to MenuManager; not observed deeply.
  const _bridge = shallowRef(null);
  function setBridge(manager) { _bridge.value = manager; }

  // ── Actions called by Vue components ──
  // Forward entry into the start menu (title → start). Distinct from back(),
  // which reaches the same screen while ascending the stack and so inverts the
  // slide direction.
  function showStartMenu() { _bridge.value?.showStartMenu(); }

  function showEditorTrackSelect() { _bridge.value?.showEditorTrackSelect(); }

  function startEditor(key) {
    if (!_bridge.value) return;
    _bridge.value.selectedTrack = key;
    _bridge.value.onStartEditor();
  }

  function selectPlayerVehicle(key) { if (!_bridge.value) return; _bridge.value.setSelectedVehicle(key); }
  function setSelectedTrack(key) { if (!_bridge.value) return; _bridge.value.setSelectedTrack(key); }
  function setSelectedLaps(laps) { if (!_bridge.value) return; _bridge.value.setSelectedLaps(laps); }
  function setSelectedAIDrivers(count) { if (!_bridge.value) return; _bridge.value.setSelectedAIDrivers(count); }
  function setSelectedAIVehicleType(key) { if (!_bridge.value) return; _bridge.value.setSelectedAIVehicleType(key); }
  function setSelectedReverse(val) { selectedReverse.value = !!val; if (_bridge.value) _bridge.value.selectedReverse = !!val; }
  function setSelectedNight(val) { selectedNight.value = !!val; if (_bridge.value) _bridge.value.selectedNight = !!val; }
  function setSelectedWeather(val) { selectedWeather.value = val; if (_bridge.value) _bridge.value.selectedWeather = val; }
  function showPitMenu(pitMode = 'single race') {
    if (pitMode === 'single race') mode.value = 'single race';
    _bridge.value?.showPitMenu(pitMode);
  }

  function startPracticeMode() {
    mode.value = 'practice';
    _bridge.value?.onStartPractice();
  }

  function showOnlineLobby() { _bridge.value?.showOnlineLobby(); }
  function showOnlineRoom() { _bridge.value?.showOnlineRoom(); }
  function startOnlineRace(config) {
    mode.value = 'online';
    _bridge.value?.onStartOnlineRace(config);
  }

  function resume()       { navDirection.value = 'back'; _bridge.value?.onResume(); }
  function reset()        { navDirection.value = 'back'; _bridge.value?.onReset(); }
  function exit()         { navDirection.value = 'back'; _bridge.value?.onExit(); }
  function editorResume() { navDirection.value = 'back'; _bridge.value?.onEditorResume(); }
  function editorSave()   { _bridge.value?.onEditorSave(); }
  function editorLoad()   { _bridge.value?.onEditorLoad(); }
  function editorExit()   { navDirection.value = 'back'; _bridge.value?.onEditorExit(); }
  function settings(returnTo = 'start') {
    settingsReturnScreen.value = returnTo;
    _bridge.value?.onSettings();
  }

  function back(target) {
    if (!_bridge.value) return;
    navDirection.value = 'back';
    if (target === 'start')            _bridge.value.showStartMenu();
    else if (target === 'pause')       _bridge.value.showPauseMenu();
  }

  function refreshTrackList() { _bridge.value?._refreshTrackList(); }

  // ── Upgrade / pit actions ────────────────────────────────────────────────
  function purchaseUpgrade(id)     { _bridge.value?.onPurchaseUpgrade(id); }
  function resetUpgrades() {
    resetPlayerUpgrades();
    upgrades.value = getUpgradeCatalog({ balance: 0, ignoreBalance: true });
  }

  // ── Progression (unlocks) ──────────────────────────────────────────────
  function resetProgression() {
    resetPlayerProgress();
    _bridge.value?._refreshTrackList();
    _bridge.value?._refreshVehicleList();
  }
  function unlockAllContent() {
    unlockAllProgress();
    _bridge.value?._refreshTrackList();
    _bridge.value?._refreshVehicleList();
  }
  function unlockAllTrucksContent() {
    unlockAllTrucks();
    _bridge.value?._refreshVehicleList();
  }
  function unlockPackContent(packId) {
    unlockPack(packId);
    _bridge.value?._refreshTrackList();
  }
  function selectPlayerColor(key)  { selectedPlayerColor.value = key; if (!_bridge.value) return; _bridge.value.setSelectedPlayerColor(key); }
  function startHotLapMode()          { mode.value = 'hot lap'; _bridge.value?.onStartHotLap(); }
  function startSingleRace()        { mode.value = 'single race'; _bridge.value?.onStartSingleRace(); }
  function singleRaceExit()        { navDirection.value = 'back'; mode.value = null; singleRaceData.value = null; _bridge.value?.onExit(); }
  function setMode(nextMode)       { mode.value = nextMode; }

  // ── Championship actions ───────────────────────────────────────────────────
  function showChampionshipSetup() { _bridge.value?.onShowChampionshipSetup(); }
  function setChampInitials(v)     { champInitials.value = String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5); }
  function setChampPackId(id)      { champPackId.value = id; }
  function setChampReverseMode(v)  { champReverseMode.value = v; }
  function setChampNightMode(v)    { champNightMode.value = v; }
  function setChampWeather(v)      { champWeather.value = v; }
  function startChampionship()     { mode.value = 'championship'; _bridge.value?.onStartChampionship(); }
  function continueChampionship()  { _bridge.value?.onContinueChampionship(); }
  function resumeChampionship()    { mode.value = 'championship'; _bridge.value?.onResumeChampionship(); }
  function retireChampionship()    { navDirection.value = 'back'; mode.value = null; _bridge.value?.onRetireChampionship(); }
  function championshipExit()      { navDirection.value = 'back'; championshipData.value = null; mode.value = null; _bridge.value?.onChampionshipExit(); }

  function setLoading(visible, message = null) {
    loadingVisible.value = !!visible;
    if (typeof message === 'string' && message.length) loadingMessage.value = message;
  }

  return {
    screen, isPaused, trackList, vehicleList, selectedTrack, selectedLaps, selectedAIDrivers, selectedAIVehicleType, selectedVehicle, selectedPlayerColor, mode,
    selectedReverse, selectedNight, selectedWeather, navDirection, setNavDirection, liveBackdrop,
    pitData, singleRaceData, championshipData, upgrades,
    champInitials, champPackId, activePackIds, champReverseMode, champNightMode, champWeather, hasActiveChampionship,
    loadingVisible, loadingMessage,
    settingsReturnScreen,
    setBridge,
    showStartMenu,
    showEditorTrackSelect,
    startEditor,
    selectPlayerVehicle, setSelectedTrack, setSelectedLaps, setSelectedAIDrivers, setSelectedAIVehicleType, showPitMenu, startPracticeMode,
    showOnlineLobby, showOnlineRoom, startOnlineRace,
    setSelectedReverse,
    setSelectedNight,
    setSelectedWeather,
    resume, reset, exit,
    editorResume, editorSave, editorLoad, editorExit,
    settings, back, refreshTrackList,
    purchaseUpgrade, resetUpgrades, resetProgression, unlockAllContent, unlockAllTrucksContent, unlockPackContent,selectPlayerColor, startHotLapMode, startSingleRace, singleRaceExit,
    showChampionshipSetup, setChampInitials, setChampPackId, setChampReverseMode, setChampNightMode, setChampWeather, startChampionship, continueChampionship, resumeChampionship, retireChampionship, championshipExit,
    setMode,
    setLoading,
  };
});
