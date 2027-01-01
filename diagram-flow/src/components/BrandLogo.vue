<template>
  <svg
    class="brand-logo"
    :width="size"
    :height="size"
    viewBox="0 0 48 48"
    role="img"
    aria-label="logo"
  >
    <defs>
      <linearGradient id="df-brand-grad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#2F6BFF" />
        <stop offset="1" stop-color="#17B8A6" />
      </linearGradient>
    </defs>
    <rect x="2" y="2" width="44" height="44" rx="12" fill="url(#df-brand-grad)" />
    <path
      d="M17 15h14M16.5 18.2l5.6 11.2M31.5 18.2l-5.6 11.2"
      fill="none"
      stroke="#fff"
      stroke-width="3"
      stroke-linecap="round"
    />
    <circle cx="14" cy="15" r="3.4" fill="#fff" />
    <circle cx="34" cy="15" r="3.4" fill="#fff" />
    <circle cx="24" cy="33" r="3.4" fill="#fff" />
  </svg>
</template>

<script setup lang="ts">
withDefaults(defineProps<{ size?: number | string }>(), { size: 24 });
</script>

<style scoped>
.brand-logo {
  display: inline-block;
  flex: none;
  vertical-align: middle;
}
</style>
