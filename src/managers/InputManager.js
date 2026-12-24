import { Vector3 } from "@babylonjs/core";
import { loadControlsSettings } from "../settingsStorage.js";

const DRIVING_BINDING_KEYS = {
  forward: "Gas",
  back: "Brake/Reverse",
  left: "Steer Left",
  right: "Steer Right",
  handbrake: "Handbrake",
  boost: "Use Nitro",
  reset: "Reset Truck",
  cycleCamera: "Cycle Camera",
  toggleDebug: "Toggle Debug",
  togglePhotoMode: "Toggle Photo Mode",
  zoomIn: "Zoom In",
  zoomOut: "Zoom Out",
};

const DEFAULT_DRIVING_CODES = {
  forward: "KeyW",
  back: "KeyS",
  left: "KeyA",
  right: "KeyD",
  handbrake: "Space",
  boost: "KeyQ",
  reset: "KeyR",
  cycleCamera: "KeyC",
  toggleDebug: "Backslash",
  togglePhotoMode: "KeyP",
  zoomIn: "Equal",
  zoomOut: "Minus",
};

function resolveDrivingCodes() {
  const settings = loadControlsSettings();
  const driving = settings?.driving || {};

  const getCode = (action) => {
    const configured = driving[DRIVING_BINDING_KEYS[action]];
    return (typeof configured === "string" && configured.trim()) || DEFAULT_DRIVING_CODES[action];
  };

  return {
    forward: getCode("forward"),
    back: getCode("back"),
    left: getCode("left"),
    right: getCode("right"),
    handbrake: getCode("handbrake"),
    boost: getCode("boost"),
    reset: getCode("reset"),
    cycleCamera: getCode("cycleCamera"),
    toggleDebug: getCode("toggleDebug"),
    togglePhotoMode: getCode("togglePhotoMode"),
    zoomIn: getCode("zoomIn"),
    zoomOut: getCode("zoomOut"),
  };
}

// Getting back on the gas mid-turn after coasting kicks the rear loose, like a
// short tap of the handbrake.
const GAS_KICK_MIN_COAST_MS = 200; // turning off the gas at least this long arms it
const GAS_KICK_MS = 300;           // how long the rear stays loose

/**
 * InputManager - Handles all keyboard input
 */
export class InputManager {
  constructor(truck, cameraController) {
    this.truck = truck;
    this.cameraController = cameraController;
    this._disposed = false;
    this._loadSettings();

    this._coastTurnSince = null; // when the player began turning off the gas, null if they aren't
    this._gasKickUntil = 0;
    this._movement = {};         // reused result of getMovementInput

    // Movement input state
    this.input = { 
      forward: false, 
      back: false, 
      left: false, 
      right: false,
      handbrake: false
    };
    
    // Callbacks for special actions
    this.onResetCallback = null;
    this.onBoostCallback = null;
    this.onPauseCallback = null;
    this.onToggleDebugCallback = null;
    this.onToggleVehicleDebugCallback = null;
    this.onTogglePhotoModeCallback = null;

    this.setupEventListeners();
  }

  _loadSettings() {
    this.drivingCodes = resolveDrivingCodes();
    this.separateHandbrake = loadControlsSettings().drivingOptions.separateHandbrake;
  }

  setupEventListeners() {
    // Store bound functions so we can remove them later
    this.boundKeyDown = (e) => this.handleKeyDown(e);
    this.boundKeyUp = (e) => this.handleKeyUp(e);
    // Rebinding keys from the pause menu mid-race takes effect immediately.
    this.boundControlsChanged = () => this._loadSettings();

    // Alt-tabbing away swallows the keyup, so let go of everything on blur.
    this.boundBlur = () => {
      for (const key of Object.keys(this.input)) this.input[key] = false;
      this._coastTurnSince = null;
      this._gasKickUntil = 0;
    };

    window.addEventListener("blur", this.boundBlur);
    window.addEventListener("keydown", this.boundKeyDown);
    window.addEventListener("keyup", this.boundKeyUp);
    window.addEventListener("offroad:controls-settings-changed", this.boundControlsChanged);
  }

  dispose() {
    this._disposed = true;
    window.removeEventListener("blur", this.boundBlur);
    window.removeEventListener("keydown", this.boundKeyDown);
    window.removeEventListener("keyup", this.boundKeyUp);
    window.removeEventListener("offroad:controls-settings-changed", this.boundControlsChanged);
  }

  handleKeyDown(e) {
    if (this._disposed) return;
    // Movement
    if (e.code === this.drivingCodes.forward) {
      if (this._coastTurnSince !== null && performance.now() - this._coastTurnSince >= GAS_KICK_MIN_COAST_MS) {
        this._gasKickUntil = performance.now() + GAS_KICK_MS;
      }
      this.input.forward = true;
    }
    if (e.code === this.drivingCodes.back) this.input.back = true;
    if (e.code === this.drivingCodes.left) this.input.left = true;
    if (e.code === this.drivingCodes.right) this.input.right = true;
    if (e.code === this.drivingCodes.handbrake) this.input.handbrake = true;
    this._trackCoastTurn();

    // Zoom keeps stepping while held; every other action fires once per press.
    if (e.code === this.drivingCodes.zoomIn) {
      this.cameraController.zoomIn();
    }
    if (e.code === this.drivingCodes.zoomOut) {
      this.cameraController.zoomOut();
    }
    if (e.repeat) return;
    
    // Nitro boost
    if (e.code === this.drivingCodes.boost) {
      if (this.onBoostCallback) {
        this.onBoostCallback();
      }
    }
    
    // Reset
    if (e.code === this.drivingCodes.reset) {
      if (this.onResetCallback) {
        this.onResetCallback();
      }
    }
    
    // Pause/Menu
    if (e.code === "Escape") {
      if (this.onPauseCallback) {
        this.onPauseCallback();
      }
    }

    // Camera mode toggle
    if (e.code === this.drivingCodes.cycleCamera) {
      this.cameraController.toggleMode();
    }


    // Toggle debug panel
    if (e.code === this.drivingCodes.toggleDebug) {
      if (this.onToggleDebugCallback) this.onToggleDebugCallback();
    }

    // Toggle vehicle handling overlay (practice mode debug tuning)
    if (e.code === "KeyV") {
      if (this.onToggleVehicleDebugCallback) this.onToggleVehicleDebugCallback();
    }

    // Screenshot camera toggle
    if (e.code === this.drivingCodes.togglePhotoMode) {
      if (this.onTogglePhotoModeCallback) {
        this.onTogglePhotoModeCallback();
      }
    }
  }

  handleKeyUp(e) {
    if (e.code === this.drivingCodes.forward) this.input.forward = false;
    if (e.code === this.drivingCodes.back) this.input.back = false;
    if (e.code === this.drivingCodes.left) this.input.left = false;
    if (e.code === this.drivingCodes.right) this.input.right = false;
    if (e.code === this.drivingCodes.handbrake) this.input.handbrake = false;
    this._trackCoastTurn();
  }

  _trackCoastTurn() {
    const { forward, back, left, right, handbrake } = this.input;
    if ((left || right) && !forward && !back && !handbrake) this._coastTurnSince ??= performance.now();
    else this._coastTurnSince = null;
  }

  /**
   * What the player is asking of the truck right now. Unless the handbrake is
   * set up as a separate control, both brake keys do both jobs: slow the truck
   * (then reverse) and let the rear go.
   */
  getMovementInput() {
    const { forward, back, left, right, handbrake } = this.input;
    const brake = back || handbrake;
    const gasKick = forward && (left || right) && performance.now() < this._gasKickUntil;
    const m = this._movement;
    m.forward = forward;
    m.back = this.separateHandbrake ? back : brake;
    m.left = left;
    m.right = right;
    m.handbrake = (this.separateHandbrake ? handbrake : brake) || gasKick;
    return m;
  }

  onReset(callback) {
    this.onResetCallback = callback;
  }

  onBoost(callback) {
    this.onBoostCallback = callback;
  }

  onTogglePhotoMode(callback) {
    this.onTogglePhotoModeCallback = callback;
  }

  onPause(callback) {
    this.onPauseCallback = callback;
  }

  onToggleDebug(callback) {
    this.onToggleDebugCallback = callback;
  }

  onToggleVehicleDebug(callback) {
    this.onToggleVehicleDebugCallback = callback;
  }
}
