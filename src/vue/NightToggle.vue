<template>
  <button
    class="whitespace-nowrap rounded-[10px] border-2 bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
    :class="store.selectedNight ? 'border-[#ffe066] text-[#ffe066]' : 'border-[#444]'"
    @click="store.setSelectedNight(!store.selectedNight)"
  >
    <i class="bi mr-1"
      :class="{
        'bi-square-fill': !store.selectedNight,
        'bi-check-square-fill': store.selectedNight
      }"></i> Night
  </button>
</template>

<script setup>
import { useMenuStore } from './store.js';

const store = useMenuStore();
</script>
