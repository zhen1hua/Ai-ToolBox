import { createApp, defineComponent, h, nextTick } from 'vue';
import { NConfigProvider } from 'naive-ui';
import { afterEach, describe, expect, it } from 'vitest';
import AgencyAgentsPage from '../../src/renderer/pages/AgencyAgentsPage.vue';
import { getThemeOverrides } from '../../src/renderer/theme';
import type { AgencyAgentEntry, AgencyCatalog, AgencyDivision } from '../../src/shared/agency-agents-catalog';

const SHA = 'a'.repeat(40);

function division(id: string, label: string, color: string): AgencyDivision {
  return { id, label, icon: 'Code', color };
}

function agent(divisionId: string, role: string, size = 4096): AgencyAgentEntry {
  return {
    id: `${divisionId}/${role}`,
    division: divisionId,
    role,
    path: `${divisionId}/${role}.md`,
    blobSha: SHA,
    size,
    nameFromPath: role.split('-').join(' '),
    sourceUrl: `https://raw.githubusercontent.com/x/y/${SHA}/${divisionId}/${role}.md`,
  };
}

/** 三个部门、四条角色，外加一个没有任何角色的部门（应在侧栏被跳过） */
const CATALOG: AgencyCatalog = {
  commitSha: SHA,
  divisions: [
    division('design', 'Design', '#EC4899'),
    division('engineering', 'Engineering', '#3B82F6'),
    division('healthcare', 'Healthcare', '#0D9488'),
  ],
  agents: [
    agent('design', 'design-ui'),
    agent('engineering', 'engineering-code-reviewer'),
    agent('engineering', 'engineering-frontend'),
    agent('engineering', 'engineering-backend', 93 * 1024),
  ],
  fetchedAt: '2026-12-14T00:00:00.000Z',
};

interface MountedRail {
  container: HTMLDivElement;
  unmount: () => void;
}

let mounted: MountedRail | undefined;

async function mountPage(listCatalog: () => Promise<AgencyCatalog | null>): Promise<HTMLDivElement> {
  window.electronAPI = { agency: { listCatalog } } as unknown as typeof window.electronAPI;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const app = createApp(defineComponent({
    setup: () => () => h(NConfigProvider, { themeOverrides: getThemeOverrides('light') }, {
      default: () => h(AgencyAgentsPage),
    }),
  }));
  app.mount(container);
  mounted = { container, unmount: () => app.unmount() };

  // onMounted 里的清单读取是异步的：等微任务与一次渲染帧落地
  await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
  await nextTick();
  return container;
}

afterEach(() => {
  mounted?.unmount();
  mounted?.container.remove();
  mounted = undefined;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('角色库页面 - 部门分组列表', () => {
  it('groups agents by division, skips empty divisions and shows counts', async () => {
    const root = await mountPage(async () => CATALOG);

    const navLabels = Array.from(root.querySelectorAll('.division-nav__name')).map((el) => el.textContent?.trim());
    expect(navLabels).toEqual(['全部', '设计', '工程']);

    const badges = Array.from(root.querySelectorAll('.division-nav__badge')).map((el) => el.textContent?.trim());
    expect(badges).toEqual(['4', '1', '3']);

    expect(root.querySelectorAll('.agent-card')).toHaveLength(4);
    expect(root.textContent).toContain('共 4 个角色');
    // 单篇体量按可读单位展示，超 64KB 的角色在列表里就能看出异常
    expect(root.textContent).toContain('4.0 KB');
    expect(root.textContent).toContain('93 KB');
  });

  it('filters the content column when a division is selected', async () => {
    const root = await mountPage(async () => CATALOG);

    const engineering = Array.from(root.querySelectorAll<HTMLButtonElement>('.division-nav__item'))
      .find((button) => button.textContent?.includes('工程'));
    expect(engineering).toBeTruthy();
    engineering!.click();
    await nextTick();

    expect(root.querySelectorAll('.agent-card')).toHaveLength(3);
    // 侧栏仍保留全部部门，只有内容区收窄
    expect(root.querySelectorAll('.division-nav__item')).toHaveLength(3);
  });

  it('asks for a refresh when no local catalog exists yet', async () => {
    const root = await mountPage(async () => null);

    expect(root.querySelector('.agency-page__empty')).not.toBeNull();
    expect(root.textContent).toContain('本地还没有角色清单');
    expect(root.textContent).toContain('本地还没有清单，请刷新后浏览');
    expect(root.querySelectorAll('.agent-card')).toHaveLength(0);
  });
});
