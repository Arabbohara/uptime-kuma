<template>
    <div class="container-fluid">
        <div class="row">
            <div v-if="!$root.isMobile && !settingsOnly" class="col-12 col-md-5 col-xl-4 ps-0">
                <div>
                    <router-link to="/add" class="btn btn-primary mb-3">
                        <font-awesome-icon icon="plus" />
                        {{ $t("Add New Monitor") }}
                    </router-link>
                </div>
                <MonitorList :scrollbar="true" />
            </div>

            <div ref="container" class="mb-3 gx-0" :class="settingsOnly ? 'col-12' : 'col-12 col-md-7 col-xl-8'">
                <!-- Add :key to disable vue router re-use the same component -->
                <router-view :key="$route.fullPath" :calculatedHeight="height" />
            </div>
        </div>
    </div>
</template>

<script>
import MonitorList from "../components/MonitorList.vue";

export default {
    components: {
        MonitorList,
    },
    data() {
        return {
            height: 0,
        };
    },
    computed: {
        /** Inside the portal's 設定 page (tab 監視): settings only, without the monitor list */
        settingsOnly() {
            return window.self !== window.top && this.$route.path.startsWith("/settings");
        },
    },
    mounted() {
        this.height = this.$refs.container.offsetHeight;
    },
};
</script>

<style lang="scss" scoped>
.container-fluid {
    width: 98%;
}
</style>
