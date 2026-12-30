<template>
  <div>

    <h3 class="mb-2 text-xs uppercase italic tracking-[0.14em] text-white text-center">Truck Setup</h3>

    <section class="flex flex-row gap-4 justify-center">
      <div class="min-w-0 flex-1 basis-0 max-w-64">
        <div class="relative min-h-[200px] h-full overflow-hidden rounded-[10px] border-2 border-[#666] bg-[#0d0d0d]">
          <div class="absolute inset-0">
            <VehiclePreview3D
              :vehicle="selectedVehicleData"
              :selectedColor="selectedColor"
              :colorOptions="colorOptions"
            />
          </div>
        </div>
      </div>

      <div class="min-w-0 flex-1 basis-0 max-w-64">
        <div class="min-w-0 flex-1 basis-0 mb-3">
          <select
            class="w-full rounded-[10px] flex-grow border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
            :value="selectedVehicle"
            @change="$emit('update:selectedVehicle', $event.target.value)"
          >
            <option v-for="vehicle in sortedVehicles" :key="vehicle.key" :value="vehicle.key" :disabled="vehicle.locked">{{ vehicle.locked ? '🔒 ' : '' }}{{ vehicle.name }}</option>
          </select>
        </div>
        <div class="flex flex-row flex-wrap gap-3">
          <button
            v-for="option in colorOptions"
            :key="option.key"
            type="button"
            class="aspect-square w-8 h-8 rounded-lg border-2 border-[#555] transition duration-150 hover:scale-105 hover:border-white"
            :class="{ 'border-white shadow-[inset_0_0_0_2px_#111]': option.key === selectedColor }"
            :title="option.key"
            :aria-label="`Select ${option.key} color`"
            :style="{ backgroundColor: toCssColor(option.value) }"
            @click="$emit('update:selectedColor', option.key)"
          ></button>
        </div>
        <template v-if="selectedVehicleData">
          <p v-if="selectedVehicleData.description" class="mt-3 text-sm text-slate-300">{{ selectedVehicleData.description }}</p>
          <div class="mt-3 flex flex-col gap-1.5">
            <div v-for="stat in ratings" :key="stat.label" class="flex items-center gap-2">
              <span class="w-24 text-xs uppercase tracking-[0.08em] text-slate-400">{{ stat.label }}</span>
              <div class="relative h-2 flex-1 overflow-hidden rounded-full bg-[#2a2a2a]">
                <!-- Upgraded value, showing past the end of the stock bar on top of it -->
                <div class="absolute inset-y-0 left-0 rounded-full bg-[#ffe066]/55 transition-[width] duration-200" :style="{ width: `${stat.upgraded * 100}%` }"></div>
                <div class="absolute inset-y-0 left-0 rounded-full bg-[#ffe066] transition-[width] duration-200" :style="{ width: `${stat.value * 100}%` }"></div>
              </div>
            </div>
          </div>
        </template>
      </div>
    </section>
  </div>
</template>

<script setup>
import { computed } from 'vue';
import VehiclePreview3D from './VehiclePreview3D.vue';
import { vehicleRatings } from '../truck/vehicle-ratings.js';

const props = defineProps({
  vehicles: {
    type: Array,
    default: () => [],
  },
  selectedVehicle: {
    type: String,
    default: null,
  },
  colorOptions: {
    type: Array,
    default: () => [],
  },
  selectedColor: {
    type: String,
    default: null,
  },
  // Upgrade catalog ([{ id, level }]); empty shows the truck stock.
  upgrades: {
    type: Array,
    default: () => [],
  },
});

defineEmits(['update:selectedVehicle', 'update:selectedColor']);

const sortedVehicles = computed(() =>
  [...props.vehicles].sort((a, b) => a.name.localeCompare(b.name))
);

const selectedVehicleData = computed(() => {
  return props.vehicles.find((vehicle) => vehicle.key === props.selectedVehicle) ?? null;
});

const ratings = computed(() => {
  const vehicle = selectedVehicleData.value;
  if (!vehicle) return [];
  const levels = Object.fromEntries(props.upgrades.map((u) => [u.id, u.level]));
  const upgraded = vehicleRatings(vehicle, levels);
  return vehicleRatings(vehicle).map((stat, i) => ({ ...stat, upgraded: upgraded[i].value }));
});

function toCssColor(colorValue) {
  if (typeof colorValue === 'string') return colorValue;
  if (colorValue?.diffuse?.toHexString) return colorValue.diffuse.toHexString();
  if (colorValue?.toHexString) return colorValue.toHexString();
  return '#666666';
}
</script>
