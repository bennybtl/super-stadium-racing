import { defineStore } from 'pinia';
import { ref, reactive, computed, shallowRef } from 'vue';
import { DEFAULT_STRIPE_COLORS } from '../../objects/stripeColors.js';
import { DEFAULT_SPARK_COLOR } from '../../objects/sparkColors.js';
import { getObstacleSpec, clampObstacleCount, getDefaultMass } from '../../objects/Obstacle.js';
import { DEFAULT_BORDER_WALL } from '../../objects/BorderWall.js';
import { MAX_TRACK_LIGHTS } from '../../objects/TrackLight.js';

// ─── Editor store ─────────────────────────────────────────────────────────────
export const useEditorStore = defineStore('editor', () => {
  // Which entity type is currently selected (null | 'checkpoint' | 'hill' | 'squareHill' | 'terrainShape' | 'meshGrid' | 'polyWall' | 'flag' | 'obstacle')
  const selectedType = ref(null);
  const activeTool = ref(null);

  // Add-entity menu
  const addMenuOpen = ref(false);

  // Snap
  const snapEnabled = ref(false);
  const snapSize = ref(1);
  const gizmosVisible = ref(true);
  // Editor-only night-mode preview (night itself is a per-race setting, not a
  // track property) — lets track lights be authored under night lighting.
  const nightPreview = ref(false);

  // ── Checkpoint panel ──
  const checkpoint = reactive({
    width: 10,
    orderNum: 1,
    heading: 0,
    alternative: false,     // shares a step with the previous checkpoint
    canBeAlternative: false, // false for the first checkpoint (nothing before it)
    jokerLap: false,        // optional branch — only has to be driven once, any lap, all race
    canBeJokerLap: false,   // false for the first checkpoint (nothing before it)
  });

  // ── Hill panel ──
  const hill = reactive({
    radiusX: 10,
    radiusZ: 10,
    rotation: 0,
    height: 5,
    waterLevelOffset: 2,
    terrainType: 'none',
    blendWidth: 0,
    edgeShape: 1.75,
    flatTop: 0,
    jitter: 0,
  });

  // ── Square hill panel ──
  const squareHill = reactive({
    width: 10,
    depth: 10,
    height: 3,
    waterLevelOffset: 1,
    transition: 4,
    edgeShape: 1.75,
    jitter: 0,
    angle: 0,
    slopeMode: false,
    heightAtMin: 0,
    heightAtMax: 3,
    terrainType: 'none',
    blendWidth: 0,
    // Reverse-race behaviour — see Track.setReverse(). Same three options as
    // the drive box panel.
    reverseMode: 'active',
  });

  // ── Drive box panel ──
  const driveBox = reactive({
    width: 10,
    depth: 6,
    rotation: 0,
    height: 2,
    slopeMode: false,
    heightAtMin: 0,
    heightAtMax: 2,
    curve: 0,
    solidBase: true,
    thickness: 0.4,
    layerId: 0,
    color: 'terrain',
    sideColor: 'terrain',
    legs: true,
    // Reverse-race behaviour — see Track.setReverse(). 'active' (default,
    // unchanged), 'rotate180' (turned to face the oncoming direction — the
    // ramp case), or 'remove' (dropped entirely — a one-way jump).
    reverseMode: 'active',
  });

  // ── Terrain shape panel (rect + circle/ellipse + polygon) ──
  const terrainShape = reactive({
    shape: 'rect',
    width: 10,
    depth: 10,
    rotation: 0,
    blendWidth: 0,
    terrainType: 'mud',
    roughness: 0.15,
    pointCount: 0,
    selectedPointIndex: -1,
  });

  // ── Obstacle panel ──
  const obstacle = reactive({
    type: 'barrel',
    scale: 1,
    rotation: 0,
    count: 1,
    weight: 22,
    color: 'yellow',
    placementActive: false,
    // Type options come from obstacleLoader.getObstacleList() (see
    // ObstaclePanel.vue) — obstacles are discovered from /src/obstacles/*.json,
    // same pattern as decorations, so a new obstacle type needs no store edit.
    colorOptions: [
      { value: 'white', label: 'White' },
      { value: 'red', label: 'Red' },
      { value: 'blue', label: 'Blue' },
      { value: 'yellow', label: 'Yellow' },
      { value: 'black', label: 'Black' },
    ],
  });

  // ── Mesh grid panel ──
  const meshGrid = reactive({
    cols: 9,
    rows: 9,
    width: 160,
    depth: 160,
    maxWidth: 160,
    maxDepth: 160,
    smoothing: 0,
    angle: 0,
    falloff: 15,
    regional: false,
    stepSize: 0.5,
    hasSelection: false,
    pointHeight: 0,
  });

  // ── Bridge Mesh panel ──
  const bridgeMesh = reactive({
    cols: 4,
    rows: 2,
    width: 20,
    depth: 20,
    rotation: 0,
    thickness: 0.4,
    smoothing: 0,
    layerId: 1,
    stepSize: 0.5,
    hasSelection: false,
    pointHeight: 0,
    color: 'terrain',
    sideColor: 'terrain',
    // Reverse-race behaviour — see Track.setReverse(). Same options as the
    // drive box / square hill panels.
    reverseMode: 'active',
  });

  // ── Poly wall panel ──
  const polyWall = reactive({
    hasSelection: false,
    canHaveRadius: false,
    radius: 0,
    maxRadius: Infinity,
    smoothing: 1,
    height: 2,
    collisionHeight: 2,
    thickness: 0.5,
    closed: false,
    fence: false,
    colors: [...DEFAULT_STRIPE_COLORS],
  });

  // ── Poly hill panel ──
  const polyHill = reactive({
    hasSelection: false,
    canHaveRadius: false,
    canDeletePoint: false,
    radius: 0,
    height: 3,
    width: 5,
    terrainType: 'none',
    blendWidth: 0,
    edgeShape: 1.75,
    jitter: 0,
    closed: false,
    filled: false,
    endTaper: false,
    waterLevelOffset: 2,
    canHaveWater: false,
    isMudWater: false,
  });

  // ── Flag panel ──
  const flag = reactive({
    color: 'red',
    heading: 0,
    scale: 1,
    poleHeight: 4.2,
  });

  // ── Decoration panel (flags + banner strings)
  const decoration = reactive({
    model: null,       // selected decoration id ('flag', 'bannerString', 'tent', …)
    controls: {},      // control descriptor supplied by the decoration's controller
    color: 'red',
    width: 8,
    poleHeight: 4.2,
    height: 7.5,       // flag pole height (metres)
    heading: 0,
    scale: 1,
    mirrorX: false,    // model decorations: mirror across the X axis
    mirrorZ: false,    // model decorations: mirror across the Z axis
  });

  // ── Track Sign panel ──
  const trackSign = reactive({
    name: 'Track Name',
    rotation: 0,   // degrees
    contentType: 'text', // 'text' | 'brand'
    brandImage: 'energizer-racing.png',
    logoScale: 1,
    background: 'black', // 'black' | 'white'
    primaryColor: 'red',
    scale: 1,
    heightOffset: 0,
    width: 10,
  });

  // ── Start Position panel (starting-grid marker) ──
  const startPosition = reactive({
    mode: 'grid',       // 'grid' (generated rows) | 'custom' (hand-placed slots)
    rotation: 0,        // degrees — direction the grid faces
    columns: 2,         // trucks per row
    colSpacing: 4,      // side-to-side gap between slots
    rowSpacing: 7,      // front-to-back gap between rows
    poleIndex: 0,       // layout slot the field's leader starts on
    selectedSlot: -1,   // layout index of the picked pad, -1 = none
    slotOrder: 0,       // picked pad's place in the field, 1 = pole (0 = none)
    slotRotation: 0,    // picked pad's own heading, degrees (custom mode)
  });

  // ── Track Light panel ──
  const trackLight = reactive({
    height: 8,
    spread: 45,
    intensity: 40,
    color: 'warm',
    tilt: 45,
    rotation: 0,
    count: 0,      // track lights placed / max
    max: MAX_TRACK_LIGHTS,
  });

  // ── Banner String panel ──
  const bannerString = reactive({
    width: 8,
    poleHeight: 4.2,
    heading: 0,   // degrees, display only
  });

  // ── Action Zone panel ──
  const actionZone = reactive({
    zoneType: 'pickupSpawn',
    shape: 'circle',
    radius: 15,
    pointCount: 0,
    selectedPointIndex: -1,
    fireworkMode: 'shell',
    fireworkCount: 4,
    fireworkDuration: 2,
    fireworkColor: DEFAULT_SPARK_COLOR,
    fireworkHeight: 25,
    heading: 0,   // degrees, firework launcher cans
  });

  // ── Poly Curb panel ──
  const polyCurb = reactive({
    hasSelection: false,
    canHaveRadius: false,
    radius: 0,
    maxRadius: Infinity,
    height: 0.22,
    width: 0.9,
    closed: false,
    colors: [...DEFAULT_STRIPE_COLORS],
  });

  // ── Tunnel panel ──
  const tunnel = reactive({
    hasSelection: false,
    canHaveRadius: false,
    radius: 0,
    maxRadius: Infinity,
    width: 10,
    height: 6,
    cover: 2,
    floorTerrain: 'auto',
    floorAuto: true,
    floorY: 0,
    status: '',
  });

  // ── Track defaults ──
  const trackSettingsOpen = ref(false);
  const trackSettings = reactive({
    name: 'Untitled Track',
    id: 'untitled-track',
    width: 160,
    depth: 160,
    hidden: true,
    packId: '',
    dirtChunks: true,
    grassBlades: true,
    oobDeadSpace: false,
    allowReverse: true,
    stadiumLighting: false,
    night: false,
  });
  const trackBorderWall = reactive({ ...DEFAULT_BORDER_WALL });
  const trackDefaultTerrain = ref('packed_dirt');
  const trackBorderTerrain = ref('packed_dirt');

  // ── Test mode (back button) ──
  const testModeActive = ref(false);
  const testModeReturnKey = ref(null);

  // ── AI path editor panel actions ──
  function openAiPath() {
    _bridge.value?.openAiPath?.();
    selectedType.value = 'aiPath';
  }

  function closeAiPath() {
    _bridge.value?.closeAiPath?.();
    selectedType.value = null;
  }

  const aiPathWear = reactive({
    enabled: true,
    width: 4.0,
    intensity: 0.8,
    laneSpacing: 2.0,
    pathWander: 0.7,
    edgeSoftness: 1.0,
    secondaryPathCount: 60,
    secondaryPathStrength: 0.8,
    secondaryPathSpacing: 0.04,
  });

  const aiPathBranch = reactive({
    editingMainPath: true,
    activeBranchId: null,
    activeBranchWeight: 1,
    activeBranchJoker: false,
    activeBranchFromMainIndex: null,
    activeBranchToMainIndex: null,
    mainWaypointCount: 0,
  });
  const aiPathBranches = ref([]);

  function editMainAiPath()                 { aiPathBranch.editingMainPath = true; aiPathBranch.activeBranchId = null; _bridge.value?.editMainAiPath?.(); }
  function selectAiPathBranch(id) {
    // "Main Path" (null) rebuilds the main handles via editMainAiPath — the
    // branch selector can't match a null id, so it would no-op and leave the
    // previous branch's gizmos showing.
    if (!id) { editMainAiPath(); return; }
    aiPathBranch.editingMainPath = false;
    aiPathBranch.activeBranchId = id;
    _bridge.value?.selectAiPathBranch?.(id);
  }
  function setActiveAiPathBranchJoker(val) { aiPathBranch.activeBranchJoker = !!val; _bridge.value?.setActiveAiPathBranchJoker?.(!!val); }
  function setActiveAiPathBranchWeight(val) { aiPathBranch.activeBranchWeight = val; _bridge.value?.setActiveAiPathBranchWeight?.(val); }
  function setActiveAiPathBranchRejoinIndex(val) { aiPathBranch.activeBranchToMainIndex = val; _bridge.value?.setActiveAiPathBranchRejoinIndex?.(val); }

  // ── Terrain path panel ──
  const terrainPath = reactive({
    width: 8,
    blendWidth: 0,
    cornerRadius: 0,
    closed: false,
    roughness: 0,
    terrainType: 'mud',
  });

  // ── Paint brush panel ── (PaintEditor reads these directly)
  const paint = reactive({
    layer: 'terrain', // or roughness, a zone type (outOfBounds, …) or a kind of plant (tree, …)
    terrainType: 'packed_dirt',
    radius: 5,
    softness: 0.2,
    erase: false,
    roughness: 0.3,
    slowStrength: 3,
    boostStrength: 1.5,
    boostDuration: 1.5,
    plants: {
      tree: { preset: 'oak_medium', color: 'green', density: 0.5, minScale: 0.8, maxScale: 1.2 },
      bush: { preset: 'bush_1', color: 'green', density: 0.4, minScale: 0.7, maxScale: 1.2 },
      cactus: { preset: 'saguaro', color: 'green', density: 0.3, minScale: 0.7, maxScale: 1.2 },
      rock: { preset: 'boulder', color: 'gray', density: 0.3, minScale: 0.6, maxScale: 1.6 },
      mushroom: { density: 0.3, minScale: 0.4, maxScale: 1 },
      grass: { density: 0.5, minScale: 0.8, maxScale: 1.2 },
    },
  });

  // ── Vue panel bridge (set to EditorController instance on activate) ──
  const _bridge = shallowRef(null);
  function setBridge(controller) {
    _bridge.value = controller;
    if (!controller) { snapEnabled.value = false; snapSize.value = 1; }
  }

  const snapSizes = [0.5, 1, 2, 5];
  const isEditorActive = computed(() => _bridge.value !== null);
  function toggleSnap()    { snapEnabled.value = !snapEnabled.value; }
  function cycleSnapSize() { const idx = snapSizes.indexOf(snapSize.value); snapSize.value = snapSizes[(idx + 1) % snapSizes.length]; snapEnabled.value = true; }
  function toggleGizmosVisible() { gizmosVisible.value = !gizmosVisible.value; _bridge.value?.toggleGizmosVisible(); }
  function quickTestTrack() { _bridge.value?.quickTestTrack(); }
  function rebuildScene() { _bridge.value?.rebuildScene?.(); }
  function captureScreenshot() { _bridge.value?.captureTrackScreenshot?.(); }
  function resetCamera() { _bridge.value?.resetCamera?.(); }
  function openTrackSettings() { trackSettingsOpen.value = true; }
  function closeTrackSettings() { trackSettingsOpen.value = false; }
  function toggleTrackSettings() { trackSettingsOpen.value = !trackSettingsOpen.value; }
  function setTrackName(name) {
    trackSettings.name = name;
    _bridge.value?.changeTrackName?.(name);
  }
  function setTrackId(id) {
    trackSettings.id = id;
    _bridge.value?.changeTrackId?.(id);
  }
  function setTrackHidden(hidden) {
    trackSettings.hidden = !!hidden;
    _bridge.value?.changeTrackHidden?.(!!hidden);
  }
  function setTrackPackId(packId) {
    trackSettings.packId = packId;
    _bridge.value?.changeTrackPackId?.(packId);
  }
  function setTrackDirtChunks(enabled) {
    trackSettings.dirtChunks = !!enabled;
    _bridge.value?.changeTrackDirtChunks?.(!!enabled);
  }
  function setTrackGrassBlades(enabled) {
    trackSettings.grassBlades = !!enabled;
    _bridge.value?.changeTrackGrassBlades?.(!!enabled);
  }
  function setTrackOobDeadSpace(enabled) {
    trackSettings.oobDeadSpace = !!enabled;
    _bridge.value?.changeTrackOobDeadSpace?.(!!enabled);
  }
  function setTrackAllowReverse(enabled) {
    trackSettings.allowReverse = !!enabled;
    _bridge.value?.changeTrackAllowReverse?.(!!enabled);
  }
  function setTrackStadiumLighting(enabled) {
    trackSettings.stadiumLighting = !!enabled;
    _bridge.value?.changeTrackStadiumLighting?.(!!enabled);
  }
  function toggleNightPreview() {
    nightPreview.value = !nightPreview.value;
    _bridge.value?.toggleNightPreview?.(nightPreview.value);
  }
  function setTrackBorderWall(prop, value) {
    trackBorderWall[prop] = value;
    _bridge.value?.changeTrackBorderWall?.({ [prop]: value });
  }
  function _normalizeTrackDimension(val, fallback) {
    const numeric = Number(val);
    if (!Number.isFinite(numeric)) return fallback;
    return Math.min(320, Math.max(80, Math.round(numeric)));
  }
  function setTrackWidth(width) {
    const next = _normalizeTrackDimension(width, trackSettings.width);
    trackSettings.width = next;
    _bridge.value?.changeTrackWidth?.(next);
  }
  function setTrackDepth(depth) {
    const next = _normalizeTrackDimension(depth, trackSettings.depth);
    trackSettings.depth = next;
    _bridge.value?.changeTrackDepth?.(next);
  }

  // ── Checkpoint actions ──

  // ── Hill actions ──
  function setHillRadius(val)           { hill.radiusX = val; hill.radiusZ = val; _bridge.value?.changeHillRadius(val); }

  // ── Square Hill actions ──
  function setSquareHillHeightMin(val)  { squareHill.heightAtMin = val; _bridge.value?.changeSquareHillHeightMin(val); }
  function setSquareHillHeightMax(val)  { squareHill.heightAtMax = val; _bridge.value?.changeSquareHillHeightMax(val); }
  function setSquareHillMode(sloped)    { squareHill.slopeMode = sloped; _bridge.value?.changeSquareHillMode(sloped); }

  // ── Terrain Shape actions ──

  // ── Normal Map Decal actions ──

  // ── Poly Wall actions ──

  // ── Poly Hill actions ──

  // ── Flag actions ──

  // The Type dropdown value is a decoration id. Mirror it into panel state, then
  // let the bridge rebuild the decoration (which re-selects and repopulates the
  // control descriptor and its values).
  function setDecorationType(id) {
    decoration.model = id;
    _bridge.value?.changeDecorationType(id);
  }
  // Generic channel for every control the descriptor renders.
  function setDecorationProp(prop, val) {
    decoration[prop] = val;
    _bridge.value?.changeDecorationProp(prop, val);
  }

  // ── Track Sign actions ──

  // ── Banner String actions ──

  // ── Action Zone actions ──
  function setActionZoneType(val)     { actionZone.zoneType = val; _bridge.value?.changeActionZoneType(val); }

  // ── Poly Curb actions ──

  // ── Mesh grid actions ──
  function setMeshGridPointHeight(v) { meshGrid.pointHeight = v; _bridge.value?.setMeshGridPointHeight(v); }
  function setMeshGridDensity(v)     { meshGrid.cols = v; meshGrid.rows = v; }
  function setMeshGridWidth(v)       { meshGrid.width = v; }
  function setMeshGridDepth(v)       { meshGrid.depth = v; }
  function applyMeshGridSettings()   { _bridge.value?.applyMeshGridChanges(meshGrid.cols, meshGrid.rows, meshGrid.width, meshGrid.depth); }

  // ── Bridge Mesh actions ──
  function setBridgeMeshPointHeight(v) { bridgeMesh.pointHeight = v; _bridge.value?.setBridgeMeshPointHeight(v); }
  function setBridgeMeshThickness(v) {
    const next = Math.max(0.1, v);
    bridgeMesh.thickness = next;
    _bridge.value?.changeBridgeMeshThickness(next);
  }
  function setBridgeMeshLayerId(v) {
    const next = Math.max(0, Math.round(v));
    bridgeMesh.layerId = next;
    _bridge.value?.changeBridgeMeshLayerId(next);
  }
  function applyBridgeMeshSettings()   { _bridge.value?.applyBridgeMeshChanges(bridgeMesh.cols, bridgeMesh.rows, bridgeMesh.width, bridgeMesh.depth); }

  function setTrackDefaultTerrain(name) { trackDefaultTerrain.value = name; _bridge.value?.changeTrackDefaultTerrain(name); }
  function setTrackBorderTerrain(name) { trackBorderTerrain.value = name; _bridge.value?.changeTrackBorderTerrain(name); }

  // ── Test mode ──
  function setActiveTool(val)           { activeTool.value = val; }

  // ── Add-entity menu ──
  function openAddMenu()       { addMenuOpen.value = true; }
  function closeAddMenu()      { addMenuOpen.value = false; }
  function toggleAddMenu()     { addMenuOpen.value = !addMenuOpen.value; }

  // ── Add entity actions ──
  function setObstacleType(val) {
    const spec = getObstacleSpec(val);
    obstacle.type = val;
    obstacle.count = clampObstacleCount(spec.stack?.default, spec);
    obstacle.weight = getDefaultMass(spec, obstacle.count);
    _bridge.value?.changeObstacleType?.(val);
  }

  // ── Decal stamp / edit (one panel, any surface) ──
  const decal = reactive({ shape: 'arrow', shapes: ['arrow'], count: 3, hasCount: false, outline: false, hasOutline: false, color: 'white', colors: ['white'], text: 'TEXT', hasText: false, brand: '', brands: [], hasBrand: false, rotation: 0, width: 4, height: 4, linkScale: true, opacity: 1, thickness: 1, pointCount: 0, selectedPointIndex: -1, canHaveRadius: false, radius: 0, reverseMode: 'active' });


  // ── Generic panel plumbing ──────────────────────────────────────────────
  // Regular property setters and feature actions route through these two
  // generics instead of one named store action per property:
  //   setFeatureProp('hill', 'radiusX', v) mirrors v into the panel state
  //     object and forwards to EditorController.setFeatureProp, which
  //     dispatches to changeHillRadiusX by naming convention.
  //   featureAction('deleteSelectedHill') forwards a named controller call.
  // Only irregular setters (composite, normalizing, or convention-breaking
  // names) keep explicit actions above. New panels need zero store edits.
  const _panels = {
    checkpoint, hill, squareHill, driveBox, terrainShape, obstacle,
    meshGrid, bridgeMesh, polyWall, polyHill, flag, decoration, trackSign, startPosition, trackLight,
    bannerString, actionZone, polyCurb, aiPathWear, terrainPath, decal, tunnel,
  };
  function setFeatureProp(panelKey, prop, val) {
    const panel = _panels[panelKey];
    if (panel && prop in panel) panel[prop] = val;
    _bridge.value?.setFeatureProp?.(panelKey, prop, val);
  }
  function featureAction(method, ...args) { _bridge.value?.[method]?.(...args); }

  // ── Reorder Features panel ──
  const reorderFeaturesOpen = ref(false);
  // shallowRef, not ref: a deep ref would recursively proxy each row's
  // featureRefs — the actual track.features objects — breaking every === /
  // indexOf identity check elsewhere in the editor (delete, selection, ...)
  // that expects the raw, un-proxied feature reference.
  const featureOrderRows = shallowRef([]); // display rows built by EditorController.refreshFeatureOrderRows
  // The feature object currently selected in the editor (any type), kept in
  // sync by EditorController so the panel can highlight its row. shallowRef —
  // it only ever holds an opaque reference, compared by identity.
  const selectedFeatureRef = shallowRef(null);
  function openReorderFeatures() { reorderFeaturesOpen.value = true; _bridge.value?.refreshFeatureOrderRows?.(); }
  function closeReorderFeatures() { reorderFeaturesOpen.value = false; _bridge.value?.flushFeatureOrderRebuild?.(); }
  function toggleReorderFeatures() { reorderFeaturesOpen.value ? closeReorderFeatures() : openReorderFeatures(); }
  function previewReorderFeatures(rows) { _bridge.value?.previewReorderFeatures?.(rows); }

  return {
    setFeatureProp, featureAction,
    selectedType,
    activeTool,
    addMenuOpen,
    snapEnabled, snapSize, snapSizes,
    isEditorActive,
    checkpoint,
    hill,
    squareHill,
    driveBox,
    terrainShape,
    obstacle,
    meshGrid,
    bridgeMesh,
    polyWall,
    polyHill,
    flag,
    testModeActive, testModeReturnKey,
    setBridge,
    setHillRadius, setSquareHillHeightMin, setSquareHillHeightMax, setSquareHillMode,
    decoration,
    setDecorationType, setDecorationProp, trackSign, startPosition, trackLight,
    bannerString,
    actionZone,
    setActionZoneType, polyCurb, tunnel,
    trackSettingsOpen, trackSettings,
    openTrackSettings, closeTrackSettings, toggleTrackSettings, setTrackName, setTrackId, setTrackHidden, setTrackPackId, setTrackDirtChunks, setTrackGrassBlades, setTrackOobDeadSpace, setTrackAllowReverse, setTrackStadiumLighting, setTrackWidth, setTrackDepth,
    trackDefaultTerrain, setTrackDefaultTerrain,
    trackBorderTerrain, setTrackBorderTerrain,
    trackBorderWall, setTrackBorderWall,
    setActiveTool,
    gizmosVisible, toggleGizmosVisible,
    nightPreview, toggleNightPreview,
    toggleSnap, cycleSnapSize, quickTestTrack,
    rebuildScene, captureScreenshot, resetCamera,
    openAddMenu, closeAddMenu, toggleAddMenu,
    setObstacleType, openAiPath, closeAiPath,
    aiPathWear,
    aiPathBranch, aiPathBranches,
    editMainAiPath, selectAiPathBranch, setActiveAiPathBranchWeight, setActiveAiPathBranchJoker, setActiveAiPathBranchRejoinIndex, terrainPath, paint,
    decal,
    setMeshGridPointHeight,
    setMeshGridDensity, setMeshGridWidth, setMeshGridDepth,
    applyMeshGridSettings, setBridgeMeshPointHeight, setBridgeMeshThickness, setBridgeMeshLayerId,
    applyBridgeMeshSettings,
    reorderFeaturesOpen, featureOrderRows, selectedFeatureRef,
    openReorderFeatures, closeReorderFeatures, toggleReorderFeatures, previewReorderFeatures,
  };
});
