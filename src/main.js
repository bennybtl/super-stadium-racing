import { Engine } from "@babylonjs/core";
import { MenuManager } from "./managers/MenuManager.js";
import { trackLoader } from "./managers/TrackLoader.js";
import { vehicleLoader } from "./managers/VehicleLoader.js";
import { decorationLoader } from "./managers/DecorationLoader.js";
import { obstacleLoader } from "./managers/ObstacleLoader.js";
import { ModeController } from "./modes/ModeController.js";
import { MenuMode } from "./modes/MenuMode.js";
import { initializeSettingsStorage } from "./settingsStorage.js";
import '/src/vue/main.js';

const canvas = document.getElementById("renderCanvas");
const engine = new Engine(canvas, true);

// Ensure settings keys exist with defaults before gameplay systems read them.
initializeSettingsStorage();

const menuManager = new MenuManager();
const controller = new ModeController(engine, menuManager);
menuManager.controller = controller;

menuManager.showLoading('Loading tracks and vehicles…');

Promise.all([
  trackLoader.loadAllTracks(),
  vehicleLoader.loadAllVehicles(),
  decorationLoader.loadAllDecorations(),
  obstacleLoader.loadAllObstacles(),
]).then(() => {
  // switchTo runs its own showLoading/hideLoading around the demo-race build,
  // so the loading modal stays up until MenuMode's backdrop is actually ready.
  return controller.switchTo(MenuMode);
}).catch((err) => {
  console.error(err);
  menuManager.hideLoading();
});

window.addEventListener("resize", () => engine.resize());
