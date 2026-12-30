<template>
  <!-- Track generator: reroll until one looks fun, then open it in the editor as a new track. -->
  <Modal dismissable @close="$emit('close')">
    <h2 class="text-lg uppercase italic tracking-[0.2em] text-[#ffe066]">Generate Track</h2>

    <div class="flex flex-wrap items-center justify-center gap-6">
      <canvas ref="canvas" class="h-[380px] w-[380px] rounded-lg border-2 border-[#444] bg-[#1d2126]"></canvas>

      <div class="flex w-60 flex-col gap-3 text-white">
        <label :class="LABEL">
          Seed
          <div class="flex gap-2">
            <input v-model.trim="seed" :class="FIELD" class="min-w-0 flex-1 font-mono" spellcheck="false">
            <button :class="FIELD" class="hover:border-white hover:text-[#ffe066]" title="New random seed" @click="seed = randomSeed()">
              <i class="bi bi-dice-5-fill"></i>
            </button>
          </div>
        </label>
        <label :class="LABEL">
          Size
          <select v-model="size" :class="FIELD">
            <option v-for="s in SIZES" :key="s.join()" :value="s">{{ s[0] }} × {{ s[1] }}</option>
          </select>
        </label>
        <label :class="LABEL">
          Theme
          <select v-model="theme" :class="FIELD">
            <option :value="undefined">Surprise me</option>
            <option v-for="(t, key) in THEMES" :key="key" :value="key">{{ t.label }}</option>
          </select>
        </label>
        <label :class="LABEL">
          Crossover
          <select v-model="crossover" :class="FIELD">
            <option :value="undefined">Surprise me</option>
            <option :value="true">Yes</option>
            <option :value="false">No</option>
          </select>
        </label>
        <label :class="LABEL">
          Verticality: {{ verticality ? `${verticality}%` : 'Flat' }}
          <input v-model.number="verticality" type="range" min="0" max="100" step="5">
        </label>
        <div class="flex gap-4 text-xs font-bold uppercase tracking-wide">
          <label v-for="part in PARTS" :key="part" class="flex items-center gap-1.5">
            <input v-model="include[part]" type="checkbox"> {{ part }}
          </label>
        </div>
        <p class="h-8 text-xs leading-snug opacity-70">
          <template v-if="result">{{ result.track.name }} · {{ Math.round(result.info.length) }} m</template>
          <template v-else>No track fits these options. Try another seed.</template>
        </p>
      </div>
    </div>

    <div class="flex gap-3">
      <button class="menu-button menu-button-muted px-8 py-2 text-lg" @click="$emit('close')">Cancel</button>
      <button class="menu-button px-8 py-2 text-lg" :disabled="!result" @click="$emit('create', result.track)">Open in Editor</button>
    </div>
  </Modal>
</template>

<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import Modal from './Modal.vue';
import { generateTrack } from '../generator/index.js';
import { drawTrackPreview } from '../generator/preview.js';
import { THEMES } from '../generator/themes.js';

defineEmits(['close', 'create']);

const LABEL = 'flex flex-col gap-1 text-xs font-bold uppercase tracking-wide';
const FIELD = 'rounded-lg border-2 border-[#444] bg-[#101010] px-3 py-1.5 text-base normal-case';
const SIZES = [[160, 160], [180, 160], [200, 160], [240, 160], [160, 180], [200, 200], [120, 120]];
const PARTS = ['jumps', 'scenery'];

const randomSeed = () => String(Math.floor(1000 + Math.random() * 9000));
const seed = ref(randomSeed());
const size = ref(SIZES[0]);
const theme = ref();
const crossover = ref();
const verticality = ref(50);
const include = reactive({ jumps: true, scenery: true });
const canvas = ref(null);

const result = computed(() => {
  const [width, depth] = size.value;
  try {
    return generateTrack(seed.value, {
      width, depth, theme: theme.value, crossover: crossover.value, verticality: verticality.value / 100, ...include,
    });
  } catch (error) {
    console.warn('Track generator:', error);
    return null;
  }
});

const draw = () => drawTrackPreview(canvas.value, result.value?.track);
onMounted(draw);
watch(result, draw);
</script>
