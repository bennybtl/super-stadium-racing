<template>
  <div v-if="race.visible" class="pointer-events-none">
    <div
      v-if="race.timerVisible"
      class="fixed left-1/2 top-4 z-[1200] -translate-x-1/2"
    >
      <div class="rounded-[14px] bg-[#0c0c0c]/60 px-6 py-2 shadow-[0_10px_12px_rgba(0,0,0,0.55)]">
        <div class="flex items-center gap-3">
          <span class="h-[2px] w-10 rounded-full bg-gradient-to-r from-[#2e54ff] to-[#e61515]"></span>
          <span class="font-mono text-[28px] font-black tracking-[0.12em] text-white tabular-nums drop-shadow-[0_0_10px_rgba(0,0,0,0.8)]">
            {{ formattedTime }}
          </span>
          <span class="h-[2px] w-10 rounded-full bg-gradient-to-l from-[#e61515] to-[#2e54ff]"></span>
        </div>
      </div>
    </div>

    <div class="fixed left-1/2 bottom-4 -translate-x-1/2 z-[1200]">
      <div class="rounded-[14px] overflow-hidden bg-[#0c0c0c]/60 px-2 py-2 shadow-[0_10px_12px_rgba(0,0,0,0.62)] backdrop-blur-sm flex">
        <div class="grid gap-px" :style="gridStyle">
          <div class="flex h-full items-center justify-end text-right font-mono text-[10px] font-black uppercase tracking-[0.28em] text-[#d2cbc3] leading-none">
          </div>
          <div
            v-for="(truck, index) in race.truckStatus"
            :key="`name-${truck.id ?? index}`"
            class="text-center"
          >
            <div class="truncate font-mono text-[11px] font-bold uppercase tracking-[0.16em] text-white">
              {{ truckLabel(truck, index) }}
            </div>
          </div>

          <div class="flex h-full items-center justify-end text-right font-mono text-[10px] font-black uppercase tracking-[0.28em] text-[#d2cbc3] leading-none">
            Lap
          </div>
          <div
            v-for="(truck, index) in race.truckStatus"
            :key="`lap-${truck.id ?? index}`"
            class="text-center"
          >
            <div class="rounded-md px-2 py-1 border font-mono text-white tabular-nums" :style="cellStyle(truck, index, truck.finished ? 0.45 : 1)">
              {{ truck.lap }}/{{ truck.totalLaps }}
            </div>
          </div>

          <div class="flex h-full items-center justify-end text-right font-mono text-[10px] font-black uppercase tracking-[0.28em] text-[#d2cbc3] leading-none">
            Nitro
          </div>

          <div
            v-for="(truck, index) in race.truckStatus"
            :key="`nitro-${truck.id ?? index}`"
            class="text-center"
          >
            <div
              class="rounded-md border font-mono text-white tabular-nums"
              :class="truck.boostActive ? 'animate-pulse' : ''"
              :style="cellStyle(truck, index, truck.boostActive ? 1 : 0.82, true)"
            >
             {{ truck.boosts }}
            </div>
          </div>

          <template v-if="hasJokers">
            <div class="flex h-full items-center justify-end text-right font-mono text-[10px] font-black uppercase tracking-[0.28em] text-[#d2cbc3] leading-none">
              Joker
            </div>
            <div
              v-for="(truck, index) in race.truckStatus"
              :key="`joker-${truck.id ?? index}`"
              class="text-center font-mono tabular-nums"
              :class="jokerClass(truck)"
            >
              {{ jokerLabel(truck) }}
            </div>
          </template>
        </div>
        <div v-if="race.hotLapMode && race.visible" class="z-[1200] flex flex-col items-end gap-2 pointer-events-none mx-6">
          <div class="">
            <div class="font-mono text-[11px] font-bold uppercase tracking-[0.16em] text-[#8ab4f8]">Best Lap</div>
            <div class="font-mono text-[20px] font-black tabular-nums text-white">
              {{ race.hotLapBestMs != null ? formatMs(race.hotLapBestMs) : '--:--.--' }}
            </div>
          </div>
          <button
            class="pointer-events-auto rounded-full w-full border border-slate-700 bg-white/5 hover:text-white text-[12px] font-sans px-3 py-1 whitespace-nowrap transition duration-150 ease-in-out hover:bg-white/10"
            :class="race.hotLapGhostVisible ? 'text-[#8ab4f8]' : 'text-[#666]'"
            @click="toggleGhost"
          >
            Ghost
          </button>
        </div>
      </div>
    </div>
  </div>

  <div v-if="race.hotLapMode && race.hotLapFlashNonce > 0" class="fixed top-24 left-1/2 -translate-x-1/2 z-[1250] pointer-events-none">
    <div :key="race.hotLapFlashNonce" class="hotlap-flash text-center">
      <span
        class="whitespace-nowrap font-mono font-black tracking-[0.12em] tabular-nums drop-shadow-[0_2px_10px_rgba(0,0,0,0.85)]"
        :class="race.hotLapFlashRecord ? 'text-[34px] text-[#ffd24a]' : 'text-[28px] text-white'"
      >
        {{ race.hotLapFlashRecord ? 'New Hot Lap' : 'Lap' }}: {{ formatMs(race.hotLapFlashMs) }}
      </span>
    </div>
  </div>

  <div v-if="race.countdownVisible" class="fixed inset-0 flex items-center justify-center pointer-events-none">
    <span class="text-[20vw] font-black text-white drop-shadow-[0_0_80px_rgba(255,200,0,0.7)] leading-none select-none" :style="{ color: race.countdownText === 'GO!' ? '#00ff44' : '#ffffff' }">
      {{ race.countdownText }}
    </span>
  </div>

  <div v-if="race.oobCountdownVisible" class="fixed top-[90px] left-1/2 -translate-x-1/2 pointer-events-none">
    <div class="bg-[#6e0000]/75 border border-[#ffa0a0]/50 text-white px-3 py-2 rounded-xl text-center shadow-[0_0_14px_rgba(255,40,40,0.35)] font-mono">
      <div class="text-[11px] tracking-[1px] opacity-90">OUT OF BOUNDS</div>
      <div class="text-base font-bold">RESPAWN IN {{ race.oobCountdownSeconds }}</div>
    </div>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import { JOKER_PENALTY_MS } from '../managers/GameState.js';
import { useRaceStore } from './store.js';
import { formatLapTime as formatMs } from './formatTime.js';

const race = useRaceStore();

const gridStyle = computed(() => ({
  gridTemplateColumns: `3.75rem repeat(${Math.max(1, race.truckStatus.length)}, minmax(0, 1fr))`,
}));

// Null on a track without a joker gate.
const hasJokers = computed(() => race.truckStatus.some(t => t.jokerDone != null));

function jokerLabel(truck) {
  if (truck.jokerDone) return 'Done';
  return truck.finished ? `+${JOKER_PENALTY_MS / 1000}s` : 'Due';
}

/** Gold while the joker is still to do, flashing red once it's the last lap. */
function jokerClass(truck) {
  if (truck.jokerDone) return 'text-white/40';
  if (truck.finished) return 'text-[#ff6b6b]';
  return truck.lap === truck.totalLaps - 1 ? 'animate-pulse text-[#ff6b6b]' : 'text-[#ffd700]';
}

const formattedTime = computed(() => formatMs(race.timerMs));

function toggleGhost() {
  race.hotLapGhostVisible = !race.hotLapGhostVisible;
}

function truckLabel(truck, index) {
 return truck?.name ?? `Truck ${index + 1}`;
}

function toCssColor(color) {
  if (!color) return '#ff6b2e';
  if (typeof color === 'string') return color;
  if (typeof color.toHexString === 'function') return color.toHexString();
  if (typeof color.r === 'number' && typeof color.g === 'number' && typeof color.b === 'number') {
    const to255 = value => Math.max(0, Math.min(255, Math.round(value * 255)));
    return `rgb(${to255(color.r)} ${to255(color.g)} ${to255(color.b)})`;
  }
  return '#ff6b2e';
}

function cellStyle(truck, index, opacity = 1, nitro = false) {
  const color = toCssColor(truck?.color);
  return {
    borderColor: color,
    background: nitro
      ? `linear-gradient(180deg, rgba(0,0,0,0.9), rgba(15,15,15,0.98))`
      : `linear-gradient(180deg, rgba(255,255,255,${0.10 * opacity}), rgba(0,0,0,0.95))`,
    boxShadow: truck?.boostActive
      ? `0 0 0 1px ${color}, 0 0 18px rgba(255,255,255,0.08)`
      : `0 0 0 1px rgba(255,255,255,0.06)`,
    color: truck?.finished ? 'rgba(255,255,255,0.55)' : 'white',
  };
}

function truckChipStyle(truck, index) {
  const color = toCssColor(truck?.color);
  return {
    color: 'white'
  };
}
</script>

<style scoped>
.hotlap-flash {
  animation: hotlapFlash 2.6s ease-out forwards;
}

@keyframes hotlapFlash {
  0%   { opacity: 0; transform: translateY(-10px) scale(0.94); }
  10%  { opacity: 1; transform: translateY(0) scale(1); }
  70%  { opacity: 1; transform: translateY(0) scale(1); }
  100% { opacity: 0; transform: translateY(-6px) scale(1); }
}
</style>

