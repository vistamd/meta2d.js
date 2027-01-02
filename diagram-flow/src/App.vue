<template>
  <router-view />
  <LoginDialog />
</template>

<script lang="ts" setup>
import { initStorage } from './services/storage/indexedDb';
import LoginDialog from './components/LoginDialog.vue';

initStorage();
</script>
<style lang="postcss" scoped></style>
