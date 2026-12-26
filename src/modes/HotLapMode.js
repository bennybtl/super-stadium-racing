import { Truck } from "../truck/truck.js";
import { InputManager } from "../managers/InputManager.js";
import { UIManager } from "../managers/UIManager.js";
import { DebugManager } from "../managers/DebugManager.js";
import { StaticBodyCollisionManager } from "../managers/StaticBodyCollisionManager.js";
import { AudioManager } from "../managers/AudioManager.js";
import { TruckAudioController } from "../managers/TruckAudioController.js";
import { MusicManager } from "../managers/MusicManager.js";
import { hotLapTrackKey } from "../managers/HotLapStorage.js";
import { HotLapTracker } from "../managers/HotLapTracker.js";
import { CheckpointArrow } from "../managers/CheckpointArrow.js";
import { DriveMode } from "./DriveMode.js";
import { basicColors } from "../constants.js";
import { loadPlayerUpgrades } from "../managers/UpgradeStorage.js";
import { vehicleLoader } from "../managers/VehicleLoader.js";

/**
 * HotLapMode – single-player time trial. A thin drive mode that spawns one
 * truck and hands lap timing, the best-lap ghost, the leaderboard and the
 * hot-lap HUD to a HotLapTracker (which any mode could reuse the same way).
 */
export class HotLapMode extends DriveMode {
  constructor(controller) {
    super(controller);
    this.inputManager = null;
    this.audioManager = null;
    this.truckAudioController = null;
    this.musicManager = null;
    this.hotLap = null;
    this.uiManager = null;
    this.checkpointArrow = null;
  }

  async setup({ trackKey, vehicleKey = 'baja', playerColorKey = null, reverse = false, night = false, weather = 'clear' }) {
    const { menuManager } = this.controller;

    // Pinned seed: a hot lap's puddles stay put, so times and ghosts compare.
    const built = await this.buildDriveScene(trackKey, { night, weather, weatherSeed: 1, reverse });
    const {
      scene, cameraController, shadows, currentTrack, checkpointManager, obstacleManager, pickupManager,
    } = built;

    this.scene = scene;
    const frameProfiler = this.initFrameProfiler('HotLapMode');

    const audioManager = await AudioManager.create(scene);
    this.audioManager = audioManager;
    pickupManager.setAudioManager(audioManager);
    this.musicManager = await MusicManager.create(audioManager);
    this.musicManager.start();

    // SceneBuilder created checkpoints in forward order; rebuild for reverse so
    // gate order and headings match the chosen direction.
    if (reverse) {
      checkpointManager._reverse = true;
      checkpointManager.rebuild();
    }
    // Resolve the start/finish gate from the (possibly reversed) manager so the
    // spawn faces the correct way.
    const startFinishCp = this.getStartFinishCheckpoint(checkpointManager);

    const vehicleDef = vehicleLoader.getVehicle(vehicleKey) ?? null;
    this.truckAudioController = await TruckAudioController.create(audioManager, vehicleDef?.engineAudio);
    const playerColor = playerColorKey ? basicColors[playerColorKey]?.diffuse : null;
    const playerUpgrades = loadPlayerUpgrades();
    const playerTruck = new Truck(scene, shadows, playerColor, null, vehicleDef, playerUpgrades);
    playerTruck.setAudioController(this.truckAudioController);
    const truckDims = { width: playerTruck.width, height: playerTruck.height, depth: playerTruck.depth };

    const spawn = this.makeGridSpawner(currentTrack, checkpointManager, startFinishCp)(0);

    // -- Track overview, bottom-right --
    const playerDotColor = DriveMode.dotColor(playerTruck.diffuseColor);
    this.setupMinimap(currentTrack, startFinishCp, () => [{
      x: playerTruck.mesh.position.x,
      z: playerTruck.mesh.position.z,
      color: playerDotColor,
      isPlayer: true,
    }]);
    const spawnPos = spawn.pos;
    const heading = spawn.heading;

    playerTruck.mesh.position.copyFrom(spawnPos);
    playerTruck.state.heading = heading;
    playerTruck.mesh.rotation.y = heading;

    this.respawnTruck(playerTruck, spawnPos, heading);

    // -- UI --
    const uiManager = new UIManager();
    this.uiManager = uiManager;

    const pushTruckStatus = (lap, boostActive) => uiManager.updateTruckStatus([{
      id: 'player',
      name: 'You',
      color: playerColor ?? basicColors.red.diffuse,
      lap,
      totalLaps: '--',
      boosts: playerTruck.state.boostCount,
      boostActive,
      finished: false,
    }]);
    pushTruckStatus(0, false);

    // -- Hot-lap tracking (timing, ghost, leaderboard, HUD) --
    this.hotLap = new HotLapTracker(scene, {
      checkpointManager,
      uiManager,
      trackKey: hotLapTrackKey(trackKey, weather),
      reverse,
      vehicleKey,
      vehicleDef,
      truckDims,
      upgrades: playerUpgrades,
      onLap: ({ lapCount }) => pushTruckStatus(lapCount, playerTruck.state.boostActive),
    });

    // Pointer orbiting the truck toward the next checkpoint.
    this.checkpointArrow = new CheckpointArrow(scene, checkpointManager);

    const debugManager = new DebugManager(scene);
    this.debugManager = debugManager;
    const staticBodyCollisionManager = new StaticBodyCollisionManager(scene);
    const respawn = () => this.respawnTruck(playerTruck, spawnPos, heading, staticBodyCollisionManager);

    // Full reset back to the staging line (also re-primes the lap tracker).
    const resetHotLap = () => {
      this.hotLap.reset();
      pushTruckStatus(0, false);
      obstacleManager.rebuild();
      respawn();
    };

    this.cameraController = cameraController;
    const inputManager = new InputManager(playerTruck, cameraController);
    this.inputManager = inputManager;
    inputManager.onPause(() => menuManager.showPauseMenu());
    inputManager.onTogglePhotoMode(() => this.togglePhotoMode());
    this.setupDebugToggle(inputManager, debugManager);
    inputManager.onToggleVehicleDebug(() => debugManager.toggleVehicleOverlay());
    inputManager.onReset(() => resetHotLap());

    menuManager.onResume = () => menuManager.hideMenu();
    menuManager.onReset = () => {
      inputManager.onResetCallback();
      menuManager.hideMenu();
    };
    menuManager.onExit = () => this.controller.switchToMode('menu');

    this.installSoloDriveLoop({
      built,
      trucks: [{ truck: playerTruck, isPlayer: true }],
      inputManager,
      staticBodyCollisionManager,
      respawn,
      uiManager,
      isMenuUp: () => menuManager.isPaused,
      onStep: (dt) => frameProfiler.measure('hotlap.update', () => this.hotLap.update(playerTruck, dt)),
      onRender: (dt) => {
        frameProfiler.measure('hotlap.ghost', () => this.hotLap.updateGhost(dt, this.fixedStep.renderLag * 1000));
        frameProfiler.measure('checkpointArrow.update', () => this.checkpointArrow.update(playerTruck.mesh));
      },
    });

    return scene;
  }

  teardown() {
    if (this.hotLap) {
      this.hotLap.dispose();
      this.hotLap = null;
    }
    if (this.checkpointArrow) {
      this.checkpointArrow.dispose();
      this.checkpointArrow = null;
    }
    if (this.debugManager) {
      this.debugManager.hide();
      this.debugManager.hideVehicleOverlay();
    }
    if (this.uiManager) {
      this.uiManager.hideAll();
      this.uiManager = null;
    }
    if (this.audioManager) {
      this.truckAudioController?.stop();
      this.truckAudioController = null;
      this.musicManager?.stop();
      this.musicManager = null;
      this.audioManager.dispose();
      this.audioManager = null;
    }
    this.controller.menuManager.currentMenu = null;
    this.controller.menuManager.isPaused = false;
    this.controller.menuManager._store.isPaused = false;
    super.teardown();
  }
}
