import { Truck } from "../truck/truck.js";
import { InputManager } from "../managers/InputManager.js";
import { UIManager } from "../managers/UIManager.js";
import { DebugManager } from "../managers/DebugManager.js";
import { StaticBodyCollisionManager } from "../managers/StaticBodyCollisionManager.js";
import { AudioManager } from "../managers/AudioManager.js";
import { TruckAudioController } from "../managers/TruckAudioController.js";
import { MusicManager } from "../managers/MusicManager.js";
import { DriveMode } from "./DriveMode.js";
import { basicColors } from "../constants.js";
import { loadPlayerUpgrades } from "../managers/UpgradeStorage.js";
import { vehicleLoader } from "../managers/VehicleLoader.js";

/**
 * PracticeMode – free-drive mode for testing and practice.
 *
 * No AI trucks, no countdown, no lap/checkpoint tracking.
 * Just select a track and drive around to test handling and physics.
 */
export class PracticeMode extends DriveMode {
  constructor(controller) {
    super(controller);
    this.inputManager = null;
    this.audioManager = null;
    this.truckAudioController = null;
    this.musicManager = null;
  }

  async setup({ trackKey, vehicleKey = 'baja', playerColorKey = null, reverse = false, night = false, weather = 'clear' }) {
    const { menuManager } = this.controller;

    const built = await this.buildDriveScene(trackKey, { night, weather, reverse });
    const {
      scene, cameraController, shadows, currentTrack, checkpointManager, obstacleManager, pickupManager,
    } = built;
    // Note: Pickups are disabled by default via buildScene. We don't spawn them here.

    // Rebuild checkpoints with reverse flag (SceneBuilder already called createCheckpoints
    // with the default forward order; rebuild here so the spawn heading below flips too).
    if (reverse) {
      checkpointManager._reverse = true;
      checkpointManager.rebuild();
    }

    this.scene = scene;
    this.initFrameProfiler('PracticeMode');

    const audioManager = await AudioManager.create(scene);
    this.audioManager = audioManager;
    pickupManager.setAudioManager(audioManager);
    this.musicManager = await MusicManager.create(audioManager);
    this.musicManager.start();

    // Spawn on pole of the starting grid. Resolve the gate from the
    // (possibly reversed) checkpoint manager so the heading faces the right way.
    const startCp = this.getStartFinishCheckpoint(checkpointManager)
      ?? this.getStartFinishInfo(currentTrack).startFinishCp;

    // Create truck first so we can read its height when calculating spawnPos
    const vehicleDef = vehicleLoader.getVehicle(vehicleKey) ?? null;
    this.truckAudioController = await TruckAudioController.create(audioManager, vehicleDef?.engineAudio);
    const playerColor = playerColorKey ? basicColors[playerColorKey]?.diffuse : null;
    const playerUpgrades = loadPlayerUpgrades();
    const playerTruck = new Truck(scene, shadows, playerColor, null, vehicleDef, playerUpgrades);
    playerTruck.setAudioController(this.truckAudioController);

    const spawn = this.makeGridSpawner(currentTrack, checkpointManager, startCp)(0);

    // -- Track overview, bottom-right --
    const playerDotColor = DriveMode.dotColor(playerTruck.diffuseColor);
    this.setupMinimap(currentTrack, startCp, () => [{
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

    // Reset physics state to prevent gravity accumulation during async scene setup
    this.respawnTruck(playerTruck, spawnPos, heading);

    // -- UI --
    const uiManager = new UIManager();
    this.uiManager = uiManager;

    const debugManager = new DebugManager(scene);
    this.debugManager = debugManager;
    const staticBodyCollisionManager = new StaticBodyCollisionManager(scene);
    const respawn = () => this.respawnTruck(playerTruck, spawnPos, heading, staticBodyCollisionManager);

    // Input — ESC opens pause menu
    this.cameraController = cameraController;
    const inputManager = new InputManager(playerTruck, cameraController);
    this.inputManager = inputManager;
    inputManager.onPause(() => menuManager.showPauseMenu());
    inputManager.onTogglePhotoMode(() => this.togglePhotoMode());
    this.setupDebugToggle(inputManager, debugManager);
    this.setupInfiniteNitro(inputManager, playerTruck);
    inputManager.onToggleVehicleDebug(() => debugManager.toggleVehicleOverlay());
    inputManager.onReset(() => {
      obstacleManager.rebuild();
      respawn();
    });

    // Wire up pause callbacks
    menuManager.onResume = () => {
      menuManager.hideMenu();
    };

    menuManager.onReset = () => {
      obstacleManager.rebuild();
      inputManager.onResetCallback();
      menuManager.hideMenu();
    };

    menuManager.onExit = () => {
      this.controller.switchToMode('menu');
    };

    this.installSoloDriveLoop({
      built,
      trucks: [{ truck: playerTruck }],
      inputManager,
      staticBodyCollisionManager,
      respawn,
      uiManager,
      isMenuUp: () => menuManager.isPaused,
    });

    return scene;
  }

  teardown() {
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
    // Clear paused state so MenuMode shows the start menu rather than staying
    // stuck on the pause screen.
    this.controller.menuManager.currentMenu = null;
    this.controller.menuManager.isPaused = false;
    this.controller.menuManager._store.isPaused = false;
    super.teardown();
  }
}
