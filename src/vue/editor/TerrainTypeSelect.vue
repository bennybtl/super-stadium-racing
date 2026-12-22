<template>
  <div class="ed-label">{{ label }}</div>
  <select
    class="ed-select"
    :value="modelValue"
    v-bind="$attrs"
    @change="$emit('update:modelValue', $event.target.value)"
  >
    <option v-if="includeNone" :value="noneValue">{{ noneLabel }}</option>
    <option v-if="includeInherit" :value="inheritValue">{{ inheritLabel }}</option>
    <option value="packed_dirt">Packed Dirt</option>
    <option value="loose_dirt">Loose Dirt</option>
    <option value="loamy_dirt">Loamy Dirt</option>
    <option value="asphalt">Asphalt</option>
    <option value="mud">Mud</option>
    <option v-if="includeWater" value="water">Water</option>
    <option value="rocky">Rocky</option>
    <option value="grass">Grass</option>
    <option value="weedy_grass">Weedy Grass</option>
</select>
</template>

<script setup>
defineProps({
  label : {
    type: String,
    default: 'Terrain Type',
  },
  modelValue: {
    type: String,
    default: 'packed_dirt',
  },
  includeNone: {
    type: Boolean,
    default: true,
  },
  includeWater: {
    type: Boolean,
    default: true,
  },
  includeInherit: {
    type: Boolean,
    default: false,
  },
  noneLabel: {
    type: String,
    default: 'Default',
  },
  noneValue: {
    type: String,
    default: 'none',
  },
  inheritLabel: {
    type: String,
    default: 'Inherit',
  },
  inheritValue: {
    type: String,
    default: 'inherit',
  },
});

defineEmits(['update:modelValue']);
</script>