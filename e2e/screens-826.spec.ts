import { test, expect } from '@playwright/test';
import { mkdirSync } from 'fs';

// Throwaway: the page's new states, for review by eye.
const OUT = process.env.SHOTS_DIR || 'shots';
mkdirSync(OUT, { recursive: true });
const row = (harness: string, installed: boolean, signedIn: boolean | null) => ({
  harness, installed, version: installed ? (harness === 'claude' ? '2.1.358' : '0.180.0') : null, models: null, efforts: [],
  ...(signedIn === null ? {} : { signedIn }),
});
const machine = (platform: string, claude: [boolean, boolean | null], codex: [boolean, boolean | null]) => ({
  id: 'm1', machineId: 'mach-a', name: platform === 'linux' ? 'dev-box' : 'Alex’s MacBook', status: 'online', agentStates: [], platform, cliVersion: '0.1.464',
  runtimeInventory: [row('claude', ...claude), row('codex', ...codex)],
});
const states = {
  ready: machine('darwin', [true, true], [true, true]),
  missing: machine('darwin', [true, true], [false, null]),
  signedout: machine('darwin', [true, false], [false, null]),
  neither: machine('darwin', [false, null], [false, null]),
  linuxready: machine('linux', [true, true], [true, true]),
  linuxkey: machine('linux', [true, true], [false, null]),
};
type Look = { width: number; theme: 'light' | 'dark'; lang: 'en' | 'zh-CN' };
const looks: Look[] = [];
for (const width of [1440, 390]) for (const theme of ['light', 'dark'] as const) for (const lang of ['en', 'zh-CN'] as const) looks.push({ width, theme, lang });

for (const look of looks) {
  test(`${look.lang} ${look.theme} ${look.width}`, async ({ page, context }) => {
    test.setTimeout(240_000);
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: look.width, height: look.width === 390 ? 844 : 1000 });
    await page.clock.install();
    let machines: unknown[] = [];
    await page.addInitScript(({ theme, lang }) => {
      localStorage.setItem('token', 'fixture-only-user');
      localStorage.setItem('v2.lang', lang);
      localStorage.setItem('v2.theme', theme);
    }, look);
    await page.route('**/api/**', async (route) => {
      const { pathname, searchParams } = new URL(route.request().url());
      let data: unknown = {};
      if (pathname === '/api/auth/user') data = { _id: 'fixture-owner', username: 'alex', email: 'fixture@example.invalid', verified: true };
      else if (pathname === '/api/pods') data = [{ _id: 'fixture-pod', name: 'Workspace', type: 'chat', joinPolicy: 'invite-only', publicRead: false, communityListed: false, createdBy: { _id: 'fixture-owner' } }];
      else if (pathname === '/api/hosted/availability') data = { configured: true, caps: { agentsPerUser: 1, turnsPerDay: 200 } };
      else if (pathname === '/api/machines') data = { machines, offlineAfterMs: 90000 };
      else if (pathname === '/api/machines/setup-code') data = { code: 'Ab3_dE9-xY2zQw7K' };
      else if (pathname.startsWith('/api/machines/setup-code/')) data = { reports: [] };
      else if (pathname.endsWith('next-free-name')) data = { name: searchParams.get('base') };
      else if (pathname.includes('attention')) data = { items: [], count: 0 };
      await route.fulfill({ json: data });
    });
    const shot = async (name: string, target = '.v2-byo__layout') => {
      await page.evaluate(() => document.fonts.ready);
      const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      const spill = await page.locator(target).evaluate((root) => {
        const pane = root.closest('.v2-feature__body') || root;
        const right = pane.getBoundingClientRect().right;
        return [...root.querySelectorAll('*')].filter((el) => {
          const r = el.getBoundingClientRect();
          let p = el.parentElement;
          while (p && p !== pane) { if (/auto|scroll|hidden/.test(getComputedStyle(p).overflowX)) return false; p = p.parentElement; }
          return r.width > 0 && r.right > right + 1;
        }).map((el) => el.className || el.tagName).slice(0, 5);
      });
      console.log(`SHOT ${look.lang} ${look.theme} ${look.width} ${name} page-overflow=${wide} past-the-edge=${JSON.stringify(spill)}`);
      await page.locator(target).screenshot({ path: `${OUT}/${name}--${look.lang}-${look.theme}-${look.width}.png` });
    };
    const open = async (os: string) => {
      machines = [];
      await page.goto(`/v2/agents/byo?os=${os}`);
      await page.getByTestId('byo-mode-byo').click();
      await expect(page.getByTestId('byo-single-command')).toBeVisible();
    };
    const arrive = async (next: unknown) => {
      await page.getByTestId('byo-add-computer').locator('button.v2-byo__copy').click();
      await expect(page.getByTestId('byo-add-computer-watch')).toBeVisible();
      machines = [next];
      await page.clock.runFor(6_000);
      await expect(page.getByTestId('byo-computer-arrived')).toBeVisible();
    };
    await open('mac');
    await shot('1-computer-first-mac');
    await open('linux');
    await shot('2-computer-first-linux');
    for (const [name, next] of Object.entries(states)) {
      await open(name.startsWith('linux') ? 'linux' : 'mac');
      await arrive(next);
      await shot(`3-arrived-${name}`);
    }
    await open('mac');
    await page.getByTestId('byo-single-command').click();
    await shot('4-one-agent-form');
  });
}
