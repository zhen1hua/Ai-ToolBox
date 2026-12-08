<template>
  <ion-page>
    <MobileNavBar :title="t('settings.menus.about.title')" fallback="/tabs/settings" />

    <ion-content class="m-page-content">
      <div class="m-body about-body">
        <div class="about-hero">
          <img :src="appIcon" class="about-hero__logo" :alt="t('about.appName')" />
          <h1 class="about-hero__name">{{ t('about.appName') }}</h1>
          <span class="about-hero__tagline">{{ t('about.appDescription') }}</span>
          <span class="about-hero__pills">
            <span class="m-pill about-hero__version">{{ currentVersion || '—' }}</span>
          </span>
        </div>

        <MobileGroup :title="t('about.projectInfo')">
          <MobileRow static :title="t('about.developer')" :icon="personOutline" tone="blue" :value="t('about.developerName')" />
          <MobileRow static :title="t('about.wechat')" :icon="chatbubbleEllipsesOutline" tone="green" value="xmghrpa" />
          <button type="button" class="m-row" @click="openURL(REPO_URL)">
            <span class="m-tile about-tile--ink" aria-hidden="true"><ion-icon :icon="logoGithub" /></span>
            <span class="title">{{ t('about.github') }}</span>
            <span class="end">
              <span>{{ t('about.githubRepo') }}</span>
              <ion-icon :icon="chevronForward" class="chev" aria-hidden="true" />
            </span>
          </button>
          <MobileRow static :title="t('about.license')" :icon="documentTextOutline" tone="green" :value="t('about.licenseType')" />
        </MobileGroup>

        <MobileGroup :title="t('about.feedbackSupport')">
          <MobileRow :title="t('about.reportIssue')" :icon="bugOutline" tone="pink" show-chevron
            @click="openURL(`${REPO_URL}/issues`)" />
          <MobileRow :title="t('about.featureRequest')" :icon="bulbOutline" tone="violet" show-chevron
            @click="openURL(`${REPO_URL}/issues/new?template=feature_request.md`)" />
        </MobileGroup>
      </div>
    </ion-content>
  </ion-page>
</template>

<script setup lang="ts">
import { onMounted } from 'vue'
import { IonPage, IonContent, IonIcon } from '@ionic/vue'
import {
  bugOutline,
  bulbOutline,
  chatbubbleEllipsesOutline,
  chevronForward,
  documentTextOutline,
  logoGithub,
  personOutline
} from 'ionicons/icons'
import MobileNavBar from '~/components/mobile/ui/MobileNavBar.vue'
import MobileGroup from '~/components/mobile/ui/MobileGroup.vue'
import MobileRow from '~/components/mobile/ui/MobileRow.vue'
import { useI18n } from '~/composables/useI18n'
import { useUpdate } from '~/composables/useUpdate'

const REPO_URL = 'https://github.com/zhen1hua/Ai-ToolBox'

const { t } = useI18n()

const appIcon = new URL('../../assets/images/logo.png', import.meta.url).href

// 移动端只显示版本号：Android/iOS 已停止更新，检查更新只在桌面端提供
const { currentVersion, initVersion } = useUpdate()

const openURL = (url: string) => {
  window.open(url, '_blank')
}

onMounted(async () => {
  await initVersion()
})
</script>

<style scoped>
.m-body.about-body {
  padding-top: 4px;
}

.about-hero {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 12px 0 4px;
  text-align: center;
}

.about-hero__logo {
  display: block;
  flex: none;
  width: 88px;
  height: 88px;
  margin-bottom: 10px;
  border-radius: 20px;
  box-shadow: var(--shadow-floating);
}

.about-hero__name {
  margin: 0;
  color: var(--content-primary);
  font-size: var(--m-font-block);
  font-weight: 600;
}

.about-hero__tagline {
  color: var(--content-secondary);
  font-size: var(--m-font-sub);
}

.about-hero__pills {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}

.about-hero__version {
  font-family: var(--font-family-mono);
}

/* GitHub 的图标方块用正文色，和品牌标识保持一致 */
.m-tile.about-tile--ink {
  background: var(--content-primary);
  color: var(--surface-primary);
}
</style>
