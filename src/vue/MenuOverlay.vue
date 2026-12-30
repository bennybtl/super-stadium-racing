<template>
  <!-- Backdrop and content are siblings rather than nested so each runs its own
       transition: the backdrop cross-fades in place while the screen on top of
       it slides. -->
  <Transition name="menu-fade">
    <div
      v-if="store.screen"
      class="fixed inset-0 z-[1000] font-sans overflow-hidden pointer-events-none"
      :style="store.liveBackdrop ? null : backdropStyle"
    >
      <div class="absolute inset-0 bg-gradient-to-b from-black/25 via-black/5 to-black/50"></div>
    </div>
  </Transition>

  <Transition :name="slideName" appear @after-enter="clearNavDirection" @after-leave="clearNavDirection">
  <div
    v-if="store.screen"
    :key="store.screen"
    class="fixed inset-0 z-[1001] font-sans overflow-hidden pointer-events-none"
  >
    <template v-if="store.screen === 'title'">
      <div v-if="showSafariWarning" class="absolute inset-x-0 top-0 flex justify-center p-4">
        <div class="pointer-events-auto max-w-xl rounded-lg border-2 border-amber-400 bg-black/85 px-5 py-3 text-center shadow-[0_6px_24px_rgba(0,0,0,0.6)]">
          <div class="text-lg font-bold text-amber-300">⚠ Safari detected</div>
          <div class="mt-1 text-sm text-amber-100">
            This game runs on WebGL, which performs poorly in Safari.
            For smoother gameplay, please switch to <b>Chrome</b>, <b>Edge</b>, or <b>Firefox</b>.
          </div>
        </div>
      </div>
      <div class="absolute inset-0 flex flex-col items-center justify-flex-start gap-6">
        <img
          :src="logoSrc"
          alt="Super Stadium Racing"
          class="w-[min(70vw,615px)] max-w-full mt-24 drop-shadow-[0_10px_30px_rgba(0,0,0,0.8)] select-none"
        />
      </div>
      <div class="absolute inset-x-0 bottom-0 flex justify-center pb-10">
        <button
          class="menu-button pointer-events-auto px-14 py-5 text-4xl"
          @click="store.showStartMenu()"
        >
          Start
        </button>
      </div>
    </template>

    <div v-else class="absolute inset-0 flex flex-col items-center justify-center gap-6 p-6 pointer-events-auto">
      <!-- The main menu is short enough to carry the logo above it; the column
           layout pushes the panel down to make room. -->
      <img
        v-if="store.screen === 'start'"
        :src="logoSrc"
        alt="Super Stadium Racing"
        class="w-[min(45vw,380px)] shrink-0 drop-shadow-[0_10px_30px_rgba(0,0,0,0.8)] select-none"
      />
      <div class="menu-panel px-16 py-10 text-center" :style="panelStyle" @mousedown.stop>
      <div class="flex flex-col gap-4">

        <!-- ── Start ── -->
        <template v-if="store.screen === 'start'">
          <template v-if="store.hasActiveChampionship">
            <button class="menu-button pointer-events-auto px-10 py-4 text-2xl text-[#ffe066]" @click="store.resumeChampionship()">Resume Championship</button>
            <hr class="my-2 opacity-60">
          </template>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.showPitMenu('practice')">Practice</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.showPitMenu('hot lap')">Hot Lap</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.showPitMenu('single race')">Single Race</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.showChampionshipSetup()">Championship</button>
          <button v-if="online.serverAvailable || canWakeServer()" class="menu-button pointer-events-auto px-10 py-4 text-2xl disabled:opacity-60" :disabled="online.waking" @click="online.openOnline()">{{ online.waking ? 'Starting server…' : 'Online (beta)' }}</button>
          <p v-if="online.waking" class="text-center text-sm text-slate-400">Waking the server — this can take a minute.</p>
          <p v-else-if="online.wakeError" class="text-center text-sm text-[#ff9b9b]">{{ online.wakeError }}</p>
          <hr class="my-2 opacity-60">
          <button class="menu-button menu-button-muted pointer-events-auto px-10 py-4 text-2xl" @click="store.showEditorTrackSelect()">Track Editor</button>
          <button class="menu-button menu-button-muted pointer-events-auto px-10 py-4 text-2xl" @click="store.settings()">Settings</button>
        </template>

        <!-- ── Editor track select ── -->
        <template v-else-if="store.screen === 'editorTrackSelect'">
          <TrackSelectionCarousel
            :tracks="store.trackList"
            :modelValue="store.selectedTrack"
            :show-hidden="true"
            @update:modelValue="store.setSelectedTrack($event)"
          />
          <div class="grid grid-cols-2 gap-2">
            <button class="menu-button pointer-events-auto px-10 py-2 text-xl" @click="store.startEditor('new')">
              <i class="bi bi-plus"></i> New Track</button>
            <button class="menu-button pointer-events-auto px-10 py-2 text-xl" @click="store.startEditor(store.selectedTrack)">Edit Selected</button>
          </div>
          <button class="menu-button pointer-events-auto mt-2 px-10 py-2 text-xl" @click="showGenerate = true">
            <i class="bi bi-dice-5"></i> Generate Track</button>
          <GenerateTrackPanel v-if="showGenerate" @close="showGenerate = false" @create="editGenerated" />
          <hr class="my-2 opacity-60">
          <button class="menu-button menu-button-muted pointer-events-auto mt-1 px-10 py-2 text-xl" @click="store.back('start')">Back</button>
        </template>

        <!-- ── In-game pause ── -->
        <template v-else-if="store.screen === 'pause'">
          <h2 class="text-lg uppercase italic tracking-[0.2em] text-[#ffe066]">Pause</h2>
          <div class="grid grid-cols-5 gap-3 my-2">
            <div
              v-for="item in pauseControls"
              :key="item.label"
              class="rounded-xl border-2 border-[#999] bg-black/80 px-2 py-3 my-2 text-white shadow-[0_10px_0_0_rgba(120,120,120,1)]"
            >
              <div class="text-[13px] font-bold uppercase tracking-wide leading-tight">{{ item.label }}</div>
              <div class="text-lg font-mono leading-tight mt-1">{{ item.key }}</div>
            </div>
          </div>
          <div class="">
            <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.reset()">Reset</button>
            <button class="menu-button pointer-events-auto px-10 py-4 text-2xl mt-2" @click="store.resume()">Resume</button>
          </div>
          <button class="menu-button menu-button-muted pointer-events-auto px-10 py-4 text-2xl" @click="store.settings('pause')">Settings</button>
          <button v-if="store.mode === 'championship'" class="menu-button pointer-events-auto px-10 py-4 text-2xl text-[#ff6b6b]" @click="showRetireConfirm = true">Retire Championship</button>
          <hr class="my-2 opacity-60">
          <button class="menu-button menu-button-muted pointer-events-auto mt-1 px-10 py-4 text-2xl" @click="store.exit()">Exit</button>
          <ConfirmDialog
            v-if="showRetireConfirm"
            title="RETIRE CHAMPIONSHIP?"
            @confirm="confirmRetire"
            @cancel="showRetireConfirm = false"
          >
            This ends your championship and <b>erases its saved progress</b>. This can't be undone. Retire anyway?
          </ConfirmDialog>
        </template>

        <!-- ── Editor pause ── -->
        <template v-else-if="store.screen === 'editorPause'">
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.editorResume()">Resume Editing</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="tryEditorSave">Save Track</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl" @click="store.editorLoad()">Load Track</button>
          <hr class="my-2 opacity-60">
          <button class="menu-button menu-button-muted pointer-events-auto mt-1 px-10 py-4 text-2xl" @click="store.editorExit()">Exit to Menu</button>
          <ConfirmDialog
            v-if="showSaveOverwriteConfirm"
            title="OVERWRITE TRACK?"
            @confirm="confirmEditorSave"
            @cancel="showSaveOverwriteConfirm = false"
          >
            A track named <b>{{ saveConflictName }}</b> already exists. Overwrite it?
          </ConfirmDialog>
        </template>

        <!-- ── Settings ── -->
        <template v-else-if="store.screen === 'settings'">
          <SettingsMenu :in-race="store.settingsReturnScreen === 'pause'" @back="store.back(store.settingsReturnScreen)" />
        </template>

        <!-- ── Online (server-authoritative) race lobby ── -->
        <template v-else-if="store.screen === 'online'">
          <OnlineLobby />
        </template>
        <template v-else-if="store.screen === 'onlineRoom'">
          <OnlineRoom />
        </template>

        <!-- ── Championship setup ── -->
        <template v-else-if="store.screen === 'championshipSetup'">
          <h2 class="text-lg uppercase italic tracking-[0.2em] text-[#ffe066]">Championship</h2>
          <div class="flex flex-col items-center gap-1">
            <h3 class="mb-2 text-xs uppercase italic tracking-[0.14em] text-white">Driver Registration</h3>
            <div class="flex flex-row items-center gap-4">
              <input
                class="w-40 rounded-[10px] border-2 border-[#444] bg-[#101010] px-3 py-2 text-center text-2xl font-bold uppercase italic tracking-[0.3em] text-white focus:border-white focus:outline-none"
                :value="store.champInitials"
                maxlength="5"
                placeholder="AAA"
                @input="store.setChampInitials($event.target.value)"
              />
              <div class="text-[10px] text-left uppercase italic tracking-[0.14em] text-slate-400 max-w-32">Enter your initials to track progress</div>
            </div>
          </div>
          <div v-if="packOptions.length > 1" class="flex flex-col items-center gap-2">
            <h3 class="mb-1 text-xs uppercase italic tracking-[0.14em] text-white">Select Pack</h3>
            <div class="flex justify-center gap-2 flex-wrap">
              <button
                v-for="pack in packOptions"
                :key="pack.value"
                type="button"
                class="px-3 py-1 text-xs rounded-full border transition duration-150"
                :class="store.champPackId === pack.value
                  ? 'border-amber-400 bg-amber-400 text-black font-bold'
                  : 'border-[#555] bg-[#1a1a1a] text-slate-300 hover:border-white hover:text-white'"
                @click="store.setChampPackId(pack.value)"
              >{{ pack.label }}</button>
            </div>
          </div>
          <TruckSelection
            :vehicles="store.vehicleList"
            :selectedVehicle="store.selectedVehicle"
            :colorOptions="colorOptions"
            :selectedColor="store.selectedPlayerColor"
            @update:selectedVehicle="store.selectPlayerVehicle($event)"
            @update:selectedColor="store.selectPlayerColor($event)"
          />
          <RaceConfig :show-reverse="false" :show-night="false" :show-weather="false" />
          <div v-if="store.champPackId === REMIX_PACK_ID" class="mb-6 flex flex-row justify-center gap-8">
            <select
              class="rounded-[10px] border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
              :value="store.champReverseMode"
              @change="store.setChampReverseMode($event.target.value)"
            >
              <option value="random">Reverse: Random</option>
              <option value="off">Reverse: Off</option>
              <option value="on">Reverse: On</option>
            </select>
            <select
              class="rounded-[10px] border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
              :value="store.champNightMode"
              @change="store.setChampNightMode($event.target.value)"
            >
              <option value="random">Night: Random</option>
              <option value="off">Night: Off</option>
              <option value="on">Night: On</option>
            </select>
            <WeatherSelect include-random :modelValue="store.champWeather" @update:modelValue="store.setChampWeather($event)" />
          </div>
          <div class="flex flex-row gap-2">
            <button class="menu-button menu-button-muted pointer-events-auto px-10 flex-grow py-4 text-2xl" @click="store.back('start')">Back</button>
            <button class="menu-button pointer-events-auto px-10 py-4 text-2xl flex-grow" @click="store.startChampionship()">Start Cup</button>
          </div>
        </template>

      </div>
    </div>
    </div>
  </div>
  </Transition>

  <Transition name="menu-fade">
    <div
      v-if="store.pitData"
      class="fixed inset-0 z-[1000] font-sans overflow-hidden pointer-events-none"
      :style="store.liveBackdrop ? null : backdropStyle"
    >
      <div class="absolute inset-0 bg-gradient-to-b from-black/25 via-black/5 to-black/50"></div>
    </div>
  </Transition>

  <Transition :name="slideName" @after-enter="clearNavDirection" @after-leave="clearNavDirection">
  <div
    v-if="store.pitData"
    :key="pitScreenKey"
    class="fixed inset-0 z-[1001] font-sans overflow-hidden pointer-events-none"
  >
    <div v-if="showLockedContentHint" class="absolute inset-x-0 top-4 z-10 flex justify-center p-4 pointer-events-none">
      <div class="pointer-events-auto max-w-xl bg-white px-5 py-3 text-center shadow-[0_6px_24px_rgba(0,0,0,0.6)] rotate-[-5deg]">
        <div class="text-lg font-bold text-black">{{ lockedContentHintTitle }}</div>
        <div class="mt-1 text-sm text-black">{{ lockedContentHintBody }}</div>
      </div>
    </div>
    <div class="absolute inset-0 flex items-center justify-center pointer-events-auto">
      <div class="menu-panel px-16 py-10 text-center" :style="panelStyle" @mousedown.stop>
        <h2 class="text-xl font-bold uppercase italic tracking-[0.2em] text-[#ffe066] mb-2">{{ store.pitData.pitMode }}</h2>
        <!-- ── Championship pit (between races) ── -->
        <template v-if="store.pitData.pitMode === 'championship'">
          <div class="mb-3 flex items-baseline justify-between">
            <h2 class="text-lg uppercase italic tracking-[0.2em] text-[#ffe066]">
              Race {{ store.pitData.raceNumber }} / {{ store.pitData.totalRaces }}
            </h2>
            <div class="text-sm uppercase italic tracking-[0.14em] text-slate-300">
              Next Track: <span class="text-white">{{ store.pitData.trackName }}</span>
            </div>
          </div>

          <!-- Podium for the race that just finished -->
          <div v-if="champPodiumEntries.length" class="mb-4 h-[30vh] max-h-[420px] min-h-[260px] w-full">
            <RacePodium3D :entries="champPodiumEntries" />
          </div>

          <div class="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-[1fr_1.4fr]">
            <!-- Standings -->
            <div class="rounded-[10px] border-2 border-[#444] bg-[#101010]/80 p-3">
              <h3 class="mb-2 text-xs uppercase italic tracking-[0.14em] text-slate-400">Standings</h3>
              <table class="w-full border-collapse text-left text-xs text-slate-200">
                <thead>
                  <tr class="text-[10px] uppercase tracking-[0.16em] text-slate-500">
                    <th class="py-1 pr-2">#</th>
                    <th class="py-1 pr-2">Driver</th>
                    <th class="py-1 pr-2 text-right">Pts</th>
                    <th class="py-1 text-right">Winnings</th>
                  </tr>
                </thead>
                <tbody>
                  <tr
                    v-for="row in store.pitData.standings"
                    :key="row.id"
                    :class="{ 'text-[#ffe066]': row.isPlayer }"
                  >
                    <td class="py-1 pr-2 font-semibold">{{ row.rank }}</td>
                    <td class="py-1 pr-2">{{ row.name }}</td>
                    <td class="py-1 pr-2 text-right">{{ row.points }}</td>
                    <td class="py-1 text-right">${{ row.winnings.toLocaleString() }}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <!-- Wallet + upgrades -->
            <div>
              <TruckSetup />
              <div class="mb-2 flex items-baseline justify-between">
                <h2 class="text-lg uppercase italic tracking-[0.2em] text-[#4ade80] flex-1 text-right mr-4">Wallet</h2>
                <div class="text-lg font-bold uppercase italic tracking-[0.1em] text-[#4ade80]">
                  ${{ (store.pitData.balance ?? 0).toLocaleString() }}
                </div>
              </div>
            </div>
          </div>

          <button class="menu-button pointer-events-auto w-full px-10 py-4 text-2xl" @click="store.continueChampionship()">
            Start Race {{ store.pitData.raceNumber }}
          </button>
        </template>

        <template v-else>
        <div class="grid gap-3 text-left text-sm text-slate-300 mb-1" v-if="setupStep == 'selectTrack'">
          <TrackSelectionCarousel
            :tracks="store.trackList"
            :modelValue="store.selectedTrack"
            @update:modelValue="store.setSelectedTrack($event)"
          />
          <div class="flex justify-center mb-6">
            <TrackLapRecords :trackKey="store.selectedTrack" :weather="store.selectedWeather" />
          </div>
          <div v-if="store.pitData.pitMode === 'single race'">
            <RaceConfig />
          </div>
          <div v-else-if="store.pitData.pitMode === 'hot lap' || store.pitData.pitMode === 'practice'" class="flex justify-center gap-2">
            <ReverseToggle />
            <NightToggle />
            <WeatherSelect :modelValue="store.selectedWeather" @update:modelValue="store.setSelectedWeather($event)" />
          </div>
        </div>
        <template v-if="setupStep == 'selectTruck'">
          <div class="mb-8">
            <TruckSelection
              :vehicles="store.vehicleList"
              :selectedVehicle="store.selectedVehicle"
              :colorOptions="colorOptions"
              :selectedColor="store.pitData.selectedColorKey"
              :upgrades="store.upgrades"
              @update:selectedVehicle="store.selectPlayerVehicle($event)"
              @update:selectedColor="store.selectPlayerColor($event)"
            />
          </div>
          <div class="mb-4">
            <TruckSetup />
          </div>
        </template>
        
        <div class="flex flex-row gap-auto" v-if="setupStep === 'selectTruck'">
          <button class="menu-button menu-button-muted pointer-events-auto px-10 flex-grow py-4 text-2xl" @click="store.back('start')">Back</button>

          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl flex-grow" @click="setupStep = 'selectTrack'">
            Select Track
          </button>
        </div>
        <div class="flex flex-row gap-auto" v-if="setupStep === 'selectTrack'">
          <button class="menu-button menu-button-muted pointer-events-auto px-10 flex-grow py-4 text-2xl" @click="store.setNavDirection('back'); setupStep = 'selectTruck'">Back</button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl flex-grow" v-if="store.pitData.pitMode === 'practice'" @click="store.startPracticeMode()">
            Start Practice
          </button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl flex-grow" v-else-if="store.pitData.pitMode === 'hot lap'" @click="store.startHotLapMode()">
            Start Hot Lap
          </button>
          <button class="menu-button pointer-events-auto px-10 py-4 text-2xl flex-grow" v-else @click="store.startSingleRace()">
            Start Race
          </button>
        </div>
        </template>
      </div>
    </div>
  </div>
  </Transition>

  <!-- Build version — shown in the corner whenever any menu screen is up
       (title, pause, pit, etc.), hidden the instant a race is actually live. -->
  <div
    v-if="store.screen || store.pitData"
    class="fixed bottom-2.5 right-3.5 z-[1002] text-[11px] font-mono text-slate-400/70 drop-shadow-[0_1px_3px_rgba(0,0,0,0.8)] select-none pointer-events-none"
  >v{{ appVersion }}</div>
</template>

<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useMenuStore, useOnlineStore } from './store.js';
import { basicColors } from '../constants.js';
import { REMIX_PACK_ID } from '../config/progression.js';
import { loadControlsSettings } from '../settingsStorage.js';
import { isSafari } from '../utils/browserSupport.js';
import { version as appVersion } from '../../package.json';


import ConfirmDialog from './ConfirmDialog.vue';
import SettingsMenu from './SettingsMenu.vue';
import rebuild from '../editor/editor-rebuild.js';
import TrackSelectionCarousel from './TrackSelectionCarousel.vue';
import GenerateTrackPanel from './GenerateTrackPanel.vue';
import TruckSelection from './TruckSelection.vue';
import RaceConfig from './RaceConfig.vue';
import ReverseToggle from './ReverseToggle.vue';
import NightToggle from './NightToggle.vue';
import WeatherSelect from './WeatherSelect.vue';
import TrackLapRecords from './TrackLapRecords.vue';
import TruckSetup from './TruckSetup.vue';
import RacePodium3D from './RacePodium3D.vue';
import OnlineLobby from './OnlineLobby.vue';
import OnlineRoom from './OnlineRoom.vue';
import { canWakeServer } from '../net/server-config.js';
import { trackLoader } from '../managers/TrackLoader.js';

const store = useMenuStore();
// The Online entry appears once a configured server answers, or when it can be woken.
const online = useOnlineStore();
onMounted(() => { online.checkServer(); });

// Top 3 of the race that just finished, for the between-races championship pit.
const champPodiumEntries = computed(() => {
  const rows = store.pitData?.lastResults ?? [];
  const finishers = rows.filter((r) => !r.dnf);
  const source = finishers.length ? finishers : rows;
  return source.slice(0, 3).map((r) => ({
    position: r.finishPosition,
    name: r.name,
    vehicleKey: r.vehicleKey ?? null,
    color: r.color ?? null,
  }));
});
const showSafariWarning = isSafari();
const packOptions = computed(() => store.activePackIds.map(id => ({
  value: id,
  label: id.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
})));
const setupStep = ref('selectTruck');
// Nudge players toward Championship mode while they're browsing tracks or
// trucks in any other mode and some are still locked (championship-only pit
// screens don't browse either list at all, so they're excluded).
const showLockedContentHint = computed(() => {
  if (!store.pitData || store.pitData.pitMode === 'championship') return false;
  if (setupStep.value === 'selectTrack') return store.trackList.some(t => t.locked);
  if (setupStep.value === 'selectTruck') return store.vehicleList.some(v => v.locked);
  return false;
});
const lockedContentHintTitle = computed(() =>
  setupStep.value === 'selectTruck' ? 'UNLOCK TRUCKS' : 'UNLOCK TRACKS'
);
const lockedContentHintBody = computed(() =>
  setupStep.value === 'selectTruck'
    ? 'Finish a Championship in the top 3 to unlock its reward truck.'
    : 'Win a locked track in a Championship race to unlock it. Finish a Championship in the top 3 to unlock the next!'
);
// Each fresh pit-menu visit should start at vehicle selection, not wherever
// the previous visit left off.
watch(() => store.pitData, (newVal, oldVal) => {
  if (newVal && !oldVal) setupStep.value = 'selectTruck';
});
// The pit overlay is a single panel with two setup steps; keying the slide on
// the step makes stepping between them read like any other menu change.
const pitScreenKey = computed(() =>
  store.pitData?.pitMode === 'championship' ? 'championship pit' : setupStep.value
);

const slideName = computed(() =>
  store.navDirection === 'back' ? 'menu-slide-back' : 'menu-slide'
);

// Transition classes are applied to the element imperatively when the enter or
// leave begins, so resetting the direction here can't disturb a slide that is
// still in flight — it only affects the next one.
function clearNavDirection() { store.setNavDirection('forward'); }
const showGenerate = ref(false);

/** Open a generated track in the editor as an unsaved new track. */
function editGenerated(track) {
  showGenerate.value = false;
  trackLoader.pendingDraft = track;
  store.startEditor('new');
}

const showSaveOverwriteConfirm = ref(false);
const saveConflictName = ref('');
const showRetireConfirm = ref(false);

function confirmRetire() {
  showRetireConfirm.value = false;
  store.retireChampionship();
}

function getSaveKey() {
  const selectedTrack = window.menuManager?.selectedTrack;
  if (selectedTrack && selectedTrack !== 'new' && selectedTrack !== '__editor_live__') {
    return selectedTrack;
  }
  const track = rebuild.currentTrack;
  return track?.id || 'custom';
}

function tryEditorSave() {
  const saveKey = getSaveKey();
  const selectedTrack = window.menuManager?.selectedTrack;
  const isRenamingOrNew = !selectedTrack || selectedTrack === 'new' || selectedTrack === '__editor_live__' || saveKey !== selectedTrack;
  const existsInStorage = trackLoader.hasStoredTrack(saveKey);

  const existsAlready = existsInStorage || trackLoader.builtinKeys.has(saveKey);
  if (isRenamingOrNew && existsAlready) {
    const existing = trackLoader.tracks.get(saveKey);
    saveConflictName.value = existing?.name ?? saveKey;
    showSaveOverwriteConfirm.value = true;
    return;
  }
  store.editorSave();
}

function confirmEditorSave() {
  showSaveOverwriteConfirm.value = false;
  store.editorSave();
}

const colorOptions = Object.entries(basicColors).map(([key, value]) => ({ key, value }));
function handleKeyDown(event) {
  // Don't let ESC bail out of the between-races championship pit — that would
  // strand the active cup. The cup only exits via the final podium.
  if (event.code === 'Escape' && store.pitData && store.pitData.pitMode !== 'championship') {
    store.back('start');
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleKeyDown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', handleKeyDown);
});

const logoSrc = new URL('../assets/brands/ssr-logo.png', import.meta.url).href;

const panelStyle = {
  backgroundImage: `url(${new URL('../assets/checker-black.png', import.meta.url).href})`,
  backgroundRepeat: 'repeat',
  backgroundSize: '220px 220px',
};

// Shown behind the menus whenever the demo race isn't live (loading or failed) —
// a tiled backdrop instead of plain black.
const backdropStyle = {
  backgroundColor: '#000',
  backgroundImage: `url(${new URL('../assets/logo-background.png', import.meta.url).href})`,
  backgroundRepeat: 'repeat',
};

// Re-read on every screen change, so edits made in Settings show on return.
const controlsSettings = computed(() => (store.screen, loadControlsSettings()));

// KeyboardEvent.code -> a short label for the pause-menu keycaps, e.g.
// "KeyW" -> "W", "Backslash" -> "\". Falls back to the raw code for anything
// unrecognized (arrow keys, function keys, etc.) so a rebind never renders blank.
function formatKeyCode(code) {
  if (!code) return '?';
  if (code === 'Escape') return 'Esc';
  if (code === 'Backslash') return '\\';
  if (code === 'Slash') return '/';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Arrow')) return code.slice(5);
  return code;
}

// The pause menu's keycap grid — mirrors the driving bindings plus the two
// fixed (non-rebindable) toggles and the menu key itself.
const pauseControls = computed(() => {
  const { driving: b, drivingOptions } = controlsSettings.value;
  return [
    { label: 'Menu', key: 'Esc' },
    { label: 'Nitro', key: formatKeyCode(b['Use Nitro']) },
    { label: 'Gas', key: formatKeyCode(b['Gas']) },
    { label: 'Reset Truck', key: formatKeyCode(b['Reset Truck']) },
    { label: 'Photo', key: formatKeyCode(b['Toggle Photo Mode']) },
    { label: 'Change Cam', key: formatKeyCode(b['Cycle Camera']) },
    { label: 'Left', key: formatKeyCode(b['Steer Left']) },
    { label: 'Brake / Reverse', key: formatKeyCode(b['Brake/Reverse']) },
    { label: 'Right', key: formatKeyCode(b['Steer Right']) },
    { label: drivingOptions.separateHandbrake ? 'Handbrake' : 'Brake (2nd key)', key: formatKeyCode(b['Handbrake']) },
    { label: 'Debug', key: formatKeyCode(b['Toggle Debug']) },
  ];
});

const title = computed(() => {
  switch (store.screen) {
    case 'title':
    case 'start':             return '';
    case 'editorTrackSelect': return 'Select Track to Edit';
    case 'pause':             return 'Paused';
    case 'editorPause':       return 'Track Editor';
    case 'settings':          return 'Settings';
    default:                  return '';
  }
});
</script>


