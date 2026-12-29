<script setup>
defineProps({
  number: { type: [Number, String], required: true },
  entry: Object,
  color: { type: String, default: "blue" },
});
</script>

<template>
  <div class="team-entry-summary">
    <div class="team-entry-summary-top">
      <span class="entry-num">{{ number }}</span>
      <span v-if="entry?.type" class="badge team-mobile-entry-type" :class="'badge-type-' + color">{{ entry.type }}</span>
    </div>
    <span class="team-mobile-entry-univ">{{ entry?.univ }}</span>
    <span class="team-mobile-entry-name">{{ entry?.team }}</span>
  </div>
</template>
