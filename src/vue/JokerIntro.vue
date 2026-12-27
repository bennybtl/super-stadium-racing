<template>
  <!-- Explains the joker before the countdown. The race waits until it closes. -->
  <Modal :open="race.jokerIntroVisible">
    <div class="menu-text text-4xl text-[#ffd700]">Joker Lap</div>
    <ul class="max-w-[440px] list-disc space-y-2 pl-5 text-lg text-white">
      <li>This track has an extra route: the joker. Look for the <b class="text-[#ffd700]">gold posts</b>.</li>
      <li>Take it <b>once</b> during the race, on any lap you like.</li>
      <li>On your other laps, stick to the normal route. The joker only counts once.</li>
      <li>Finish without it and <b class="text-[#ff6b6b]">{{ JOKER_PENALTY_MS / 1000 }} seconds</b> are added to your time.</li>
    </ul>
    <label class="flex cursor-pointer items-center gap-2 text-base text-slate-300">
      <input v-model="dontShowAgain" type="checkbox" class="h-4 w-4 cursor-pointer accent-[#ffd700]" />
      Don't show again
    </label>
    <button ref="raceButton" class="menu-button px-10 py-1 text-3xl" @click="close">Race</button>
  </Modal>
</template>

<script setup>
import { ref, watch, nextTick, onUnmounted } from 'vue';
import Modal from './Modal.vue';
import { useRaceStore } from './store.js';
import { JOKER_PENALTY_MS } from '../managers/GameState.js';

const race = useRaceStore();
const dontShowAgain = ref(false);
const raceButton = ref(null);

function close() {
  race.closeJokerIntro(dontShowAgain.value);
}

// Escape closes this rather than opening the pause menu behind it.
function onKeyDown(e) {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopImmediatePropagation();
  close();
}

watch(() => race.jokerIntroVisible, async (visible) => {
  window.removeEventListener('keydown', onKeyDown, true);
  if (!visible) return;
  dontShowAgain.value = false;
  window.addEventListener('keydown', onKeyDown, true);
  await nextTick();
  raceButton.value?.focus(); // Enter starts the race
});
onUnmounted(() => window.removeEventListener('keydown', onKeyDown, true));
</script>
