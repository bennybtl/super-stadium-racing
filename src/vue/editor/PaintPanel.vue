<template>
  <EditorPanel
    v-if="editor.selectedType === 'paint'"
    title="Paint Brush"
    @close="editor.featureAction('closePaint')"
  >
    <div class="ed-hint">Drag to paint · Right-drag to pan · <kbd>Esc</kbd> to close</div>

    <div class="ed-btn-row">
      <button
        :class="paint.erase ? 'ed-btn-invert' : 'ed-btn'"
        @click="paint.erase = false"
      ><i class="bi bi-brush"></i> Paint</button>
      <button
        :class="paint.erase ? 'ed-btn' : 'ed-btn-invert'"
        title="Toggle eraser [X]"
        @click="paint.erase = true"
      ><i class="bi bi-eraser"></i> Erase</button>
    </div>

    <div class="ed-label"><span>Paint</span></div>
    <select v-model="paint.layer" class="ed-select">
      <option value="terrain">Terrain</option>
      <option value="roughness">Roughness</option>
      <option value="outOfBounds">Out of Bounds</option>
      <option value="slowZone">Slow Zone</option>
      <option value="speedBoost">Speed Boost</option>
      <optgroup label="Plants and Rocks">
        <option v-for="kind in PAINT_PLANTS" :key="kind" :value="kind">{{ PLANT_LABELS[kind] }}</option>
      </optgroup>
    </select>

    <TerrainTypeSelect v-if="paint.layer === 'terrain'" v-model="paint.terrainType" :include-none="false" />
    <div v-if="paint.erase" class="ed-hint">
      {{ eraseHint }}
    </div>

    <div v-if="paint.layer === 'terrain' && paint.terrainType === 'water' && !paint.erase" class="ed-hint">Puddles lying on the terrain. Rain adds more of its own.</div>

    <template v-if="paint.layer === 'roughness' && !paint.erase">
      <div class="ed-label">
        <span>Roughness</span>
        <span>{{ paint.roughness.toFixed(2) }}</span>
      </div>
      <input v-model.number="paint.roughness" type="range" min="0" max="1" step="0.05" class="ed-slider" />
      <div class="ed-hint">Replaces the terrain's own roughness. 0 is smooth. The ground updates when you let go.</div>
    </template>

    <template v-if="paint.layer === 'slowZone' && !paint.erase">
      <div class="ed-label">
        <span>Slow Strength</span>
        <span>{{ paint.slowStrength * 10 }}%</span>
      </div>
      <input v-model.number="paint.slowStrength" type="range" min="0.5" max="6" step="0.5" class="ed-slider" />
    </template>

    <template v-if="paint.layer === 'speedBoost' && !paint.erase">
      <div class="ed-label">
        <span>Boost Strength</span>
        <span>{{ paint.boostStrength.toFixed(2) }}×</span>
      </div>
      <input v-model.number="paint.boostStrength" type="range" min="1.1" max="2.5" step="0.05" class="ed-slider" />
      <div class="ed-label">
        <span>Boost Duration</span>
        <span>{{ paint.boostDuration.toFixed(1) }}s</span>
      </div>
      <input v-model.number="paint.boostDuration" type="range" min="0.2" max="4" step="0.1" class="ed-slider" />
    </template>
    <div v-if="['slowZone', 'speedBoost'].includes(paint.layer) && !paint.erase" class="ed-hint">
      Applies to new strokes. Paint over an area to change it.
    </div>

    <template v-if="plant && !paint.erase">
      <template v-for="(control, prop) in plantControls" :key="prop">
        <div class="ed-label"><span>{{ control.label }}</span></div>
        <select v-model="plant[prop]" class="ed-select">
          <option v-for="o in control.options" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </template>
      <div class="ed-label">
        <span>Density</span>
        <span>{{ Math.round(plant.density * 100) }}%</span>
      </div>
      <input v-model.number="plant.density" type="range" min="0.05" max="1" step="0.05" class="ed-slider" />
      <div class="ed-label">
        <span>Smallest</span>
        <span>{{ plant.minScale.toFixed(1) }}×</span>
      </div>
      <input v-model.number="plant.minScale" type="range" min="0.3" max="3" step="0.1" class="ed-slider" />
      <div class="ed-label">
        <span>Largest</span>
        <span>{{ plant.maxScale.toFixed(1) }}×</span>
      </div>
      <input v-model.number="plant.maxScale" type="range" min="0.3" max="3" step="0.1" class="ed-slider" />
      <div class="ed-hint">
        Trucks drive through these. A track holds {{ PLANT_KINDS[paint.layer].limit }}. Paint more and they thin out everywhere.
      </div>
    </template>

    <div class="ed-label">
      <span>Brush Radius [ ]</span>
      <span>{{ paint.radius }} m</span>
    </div>
    <input
      v-model.number="paint.radius"
      type="range" :min="BRUSH_RADIUS_MIN" :max="BRUSH_RADIUS_MAX" step="1"
      class="ed-slider"
    />

    <template v-if="paint.layer === 'terrain' && paint.terrainType !== 'water'">
      <div class="ed-label">
        <span>Soft Edge</span>
        <span>{{ Math.round(paint.softness * 100) }}%</span>
      </div>
      <input
        v-model.number="paint.softness"
        type="range" min="0" max="1" step="0.05"
        class="ed-slider"
      />
    </template>

    <hr class="ed-divider" />
    <div class="ed-heading">Color Key</div>
    <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-200">
      <span v-for="{ label, tint } in COLOR_KEY" :key="label" class="flex items-center gap-1.5">
        <span class="h-3 w-3 rounded-sm" :style="{ backgroundColor: `rgb(${tint.join(',')})` }"></span>
        {{ label }}
      </span>
    </div>
  </EditorPanel>
</template>

<script setup>
import { computed } from 'vue';
import { useEditorStore } from '../store.js';
import { BRUSH_RADIUS_MIN, BRUSH_RADIUS_MAX } from '../../editor/brush-limits.js';
import { ZONE_TINTS, ROUGHNESS_TINT } from '../../editor/paint-colors.js';
import { decorationLoader } from '../../managers/DecorationLoader.js';
import { PAINT_PLANTS } from '../../world/paint-grid.js';
import { PLANT_KINDS } from '../../world/paint-plants.js';
import EditorPanel from './EditorPanel.vue';
import TerrainTypeSelect from './TerrainTypeSelect.vue';

const editor = useEditorStore();
const paint = editor.paint;

// What each color of the ground tint means.
const COLOR_KEY = [
  { label: 'Out of bounds', tint: ZONE_TINTS.outOfBounds },
  { label: 'Slow', tint: ZONE_TINTS.slowZone },
  { label: 'Boost', tint: ZONE_TINTS.speedBoost },
  { label: 'Roughness', tint: ROUGHNESS_TINT },
];

const PLANT_LABELS = {
  tree: 'Trees', bush: 'Bushes', cactus: 'Cactus', rock: 'Rocks', mushroom: 'Mushrooms', grass: 'Grass',
};
// The settings of the kind being painted, if it is a plant.
const plant = computed(() => paint.plants[paint.layer]);
// Its species and color choices are the ones the hand-placed decoration has.
const plantControls = computed(() => {
  const { preset, color } = decorationLoader.getDecoration(paint.layer)?.controller?.edit.controls() ?? {};
  return preset ? { preset, color } : {};
});

const eraseHint = computed(() => {
  if (paint.layer === 'terrain') {
    return paint.terrainType === 'water' ? 'Erases only water. The ground under it stays.' : 'Erases only this type.';
  }
  if (paint.layer === 'roughness') return "Goes back to the terrain's own roughness.";
  if (plant.value) return `Erases only ${PLANT_LABELS[paint.layer].toLowerCase()}, of any species and size.`;
  return 'Erases only this zone, at any strength.';
});
</script>
