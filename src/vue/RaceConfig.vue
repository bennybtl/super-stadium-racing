<template>
  <div>
    <h3 class="mb-2 text-xs uppercase italic tracking-[0.14em] text-white text-center">Race Options</h3>

    <div class="mb-6 grid grid-cols-[repeat(auto-fit,minmax(13rem,1fr))] gap-4">
      <div>
        <select
          class="w-full rounded-[10px] flex-grow border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
          :value="store.selectedLaps"
          @change="store.setSelectedLaps(Number($event.target.value))"
        >
          <option v-for="n in [1, 3, 5, 10]" :key="n" :value="n">{{ n }} Lap{{ n > 1 ? 's' : '' }}</option>
        </select>
      </div>
      <div>
        <select
          class="w-full rounded-[10px] flex-grow border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
          :value="store.selectedAIDrivers"
          @change="store.setSelectedAIDrivers(Number($event.target.value))"
        >
          <option v-for="n in [3, 5, 7, 9]" :key="n" :value="n">{{ n }} AI Driver{{ n !== 1 ? 's' : '' }}</option>
        </select>
      </div>
      <div>
        <select
          class="w-full rounded-[10px] flex-grow border-2 border-[#444] bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
          :value="store.selectedAIVehicleType"
          @change="store.setSelectedAIVehicleType($event.target.value)"
        >
          <option v-for="vehicle in aiVehicleOptions" :key="vehicle.key" :value="vehicle.key" :disabled="vehicle.locked">{{ vehicle.locked ? '🔒 ' : '' }}{{ vehicle.name }}</option>
        </select>
      </div>
      <div v-if="showReverse">
        <ReverseToggle class="w-full" />
      </div>
      <div v-if="showNight">
        <NightToggle class="w-full" />
      </div>
      <div v-if="showWeather">
        <WeatherSelect class="w-full" :modelValue="store.selectedWeather" @update:modelValue="store.setSelectedWeather($event)" />
      </div>
    </div>
  </div>
</template>

<script setup>
  import { computed } from 'vue';
  import { useMenuStore } from './store.js';
  import ReverseToggle from './ReverseToggle.vue';
  import NightToggle from './NightToggle.vue';
  import WeatherSelect from './WeatherSelect.vue';

  // `showReverse` / `showNight` / `showWeather` toggle those controls (all hidden
  // for cups; Remix Championship has its own selects).
  defineProps({
    showReverse: { type: Boolean, default: true },
    showNight: { type: Boolean, default: true },
    showWeather: { type: Boolean, default: true },
  });

  const store = useMenuStore();

  const aiVehicleOptions = computed(() => ([
    // Keep "Random" pinned at the top; sort the actual vehicles by name.
    { key: 'random', name: 'Random', locked: false },
    ...store.vehicleList
      .map(vehicle => ({
        key: vehicle.key,
        name: vehicle.name ?? vehicle.key,
        locked: !!vehicle.locked,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  ]));
</script>