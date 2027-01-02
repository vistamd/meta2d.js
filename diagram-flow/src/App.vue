<template>
  <router-view />
  <LoginDialog />
  <AccountDialog />
</template>

<script lang="ts" setup>
import { initStorage } from './services/storage/indexedDb';
import LoginDialog from './components/LoginDialog.vue';
import AccountDialog from './components/AccountDialog.vue';

initStorage();
</script>
<style lang="postcss" scoped></style>
