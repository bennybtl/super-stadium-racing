<template>
  <select
    class="rounded-[10px] border-2 bg-[#101010] px-3 py-2.5 text-base font-bold uppercase italic tracking-[0.1em] text-white transition duration-200 hover:scale-[1.01] hover:border-white hover:text-[#ffe066]"
    :class="modelValue === 'clear' ? 'border-[#444]' : 'border-[#ffe066] text-[#ffe066]'"
    :value="modelValue"
    @change="$emit('update:modelValue', $event.target.value)"
  >
    <option v-if="includeRandom" value="random">Weather: Random</option>
    <option v-for="w in WEATHERS" :key="w.value" :value="w.value">Weather: {{ w.label }}</option>
  </select>
</template>

<script setup>
import { WEATHERS } from '../constants.js';

defineProps({
  modelValue: { type: String, default: 'clear' },
  includeRandom: { type: Boolean, default: false },
});
defineEmits(['update:modelValue']);
</script>
