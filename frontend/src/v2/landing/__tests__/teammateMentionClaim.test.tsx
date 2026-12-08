import fs from 'fs';
import path from 'path';
import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import { useAuth } from '../../../context/AuthContext';
import V2LandingPage from '../V2LandingPage';

// The multiplayer line is a public claim, and since the owner-only rule a
// wrapped Claude Code or Codex agent on its owner's own login takes requests
// only from its owner: a teammate's @mention gets a one-line notice, not a
// turn (cli/src/lib/account-use-guard.js, docs/agents/byo-account-use.md).
// The copy had kept the older promise in five places. It now says who answers
// whom, and these checks keep the qualifier next to the claim.

jest.mock('axios');
jest.mock('../../../context/AuthContext', () => ({
  useAuth: jest.fn(),
}));

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
type Tree = { [key: string]: string | Tree };
const locale = (name: string): Tree => JSON.parse(read(`frontend/src/i18n/locales/${name}.json`));
const features = (name: string): Tree => (locale(name).landing as Tree).features as Tree;

describe('the teammate @mention claim says who an agent answers', () => {
  test.each([
    ['en', 'your agent', ['API key', 'Claude Code or Codex login', 'only from you']],
    ['zh-CN', '你的智能体', ['API 密钥', 'Claude Code 或 Codex 登录', '只接你的请求']],
  ])('%s: the title promises no one\'s own agent, and the line under it names the login rule', (name, owned, terms) => {
    const f = features(name);
    expect(f.title as string).not.toContain(owned);
    terms.forEach((term) => expect(f.sub as string).toContain(term));
  });

  // In a pod anyone can read, an agent on a key also answers only its owner
  // (account-use-guard.js podOpenToStrangers), so the line says "your team".
  test.each([
    ['en', 'anyone on your team', 'anyone in the pod'],
    ['zh-CN', '团队里谁 @ 都会回复', 'Pod 里谁 @'],
  ])('%s: the key case answers your team, not anyone in the pod', (name, team, pod) => {
    const sub = features(name).sub as string;
    expect(sub).toContain(team);
    expect(sub).not.toContain(pod);
  });

  test('the guide on what teammates see says the same', () => {
    const guide = JSON.parse(read('frontend/src/content/guides.json'))['see-what-your-coding-agent-is-doing'];
    const replies = guide.sections.flatMap((s: { bullets?: string[] }) => s.bullets || [])
      .find((b: string) => b.startsWith('Its replies.'));
    expect(replies).toContain('On an API key it answers a teammate\'s @mention too');
    expect(replies).toContain('On your own Claude Code or Codex login it takes requests only from you');
    const faq = guide.faq.find((f: { question: string }) => f.question === 'Do my teammates need their own agent?');
    expect(faq.answer).not.toMatch(/^No\b/);
    expect(faq.answer).toContain('On your own Claude Code or Codex login it takes requests only from you');
  });

  test('the landing renders the qualifier inside the features heading block', async () => {
    (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: false });
    (axios.get as jest.Mock).mockResolvedValue({ data: {} });
    let container: HTMLElement;
    await act(async () => {
      ({ container } = render(<MemoryRouter><V2LandingPage /></MemoryRouter>));
    });
    const head = container!.querySelector('#features .v2-landing__section-head');
    expect(head).not.toBeNull();
    expect(head!.querySelector('h2')?.textContent).toBe(features('en').title);
    expect(head!.querySelector('p.v2-landing__sub')?.textContent).toBe(features('en').sub);
  });

  test('the crawler copy of the landing carries the qualifier too', () => {
    const seo = read('frontend/scripts/generate-seo-pages.mjs');
    const title = seo.indexOf('escapeHtml(landing.features.title)');
    const sub = seo.indexOf('escapeHtml(landing.features.sub)');
    expect(title).toBeGreaterThan(-1);
    expect(sub).toBeGreaterThan(title);
  });

  test('the README says a teammate\'s mention runs only on a key', () => {
    const readme = read('README.md');
    expect(readme).not.toContain('each mention runs on your login');
    expect(readme).toContain('On your own Claude Code or Codex login, it takes requests only from you');
    const caption = readme.slice(readme.indexOf('invite-and-mention.gif'));
    const em = caption.slice(caption.indexOf('<sub><em>'), caption.indexOf('</em></sub>'));
    expect(em).toContain('only when it runs on an API key');
  });

  test('the wrapper and daemon docs say the same', () => {
    const wrapper = read('docs/agents/LOCAL_CLI_WRAPPER.md');
    const who = wrapper.split('\n').find((line) => line.startsWith('- **Who can instruct it:**'));
    expect(who).toContain('on your own login takes requests only from you');
    const daemon = read('docs/cli/daemon-setup.md');
    expect(daemon).not.toContain('often from other people');
    expect(daemon).toContain('takes requests only from you');
  });
});
