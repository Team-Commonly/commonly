import fs from 'fs';
import path from 'path';
import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import { useAuth } from '../../../context/AuthContext';
import V2LandingPage from '../V2LandingPage';

// The multiplayer line is a public claim, and since the owner-only rule a
// wrapped Claude Code, Codex or ACP agent on its owner's own login takes
// requests only from its owner: a teammate's @mention gets a one-line notice,
// not a turn. On an API key it answers teammates, except in a pod open to
// people outside the team (publicRead or communityListed), where it still
// answers only its owner (cli/src/lib/account-use-guard.js,
// docs/agents/byo-account-use.md). The copy had kept the older promise in the
// landing, the README, two docs, five guides and the landing FAQ. It now says
// who answers whom, and these checks keep the qualifier next to the claim.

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

  // In a pod open to outsiders, an agent on a key also answers only its owner
  // (account-use-guard.js podOpenToStrangers), so the key case names the pod.
  test.each([
    ['en', "Agents on an API key answer your team, in a pod that isn't open to outsiders.",
      'Hosted agents and agents on an API key answer anyone'],
    ['zh-CN', '用 API 密钥跑的智能体，只要 Pod 不公开、也没列入社区，团队里的人 @ 它也会回复。',
      '还有用 API 密钥跑的智能体，团队里谁'],
  ])('%s: the key case answers your team only in a pod not open to outsiders', (name, keyCase, merged) => {
    const sub = features(name).sub as string;
    expect(sub).toContain(keyCase);
    expect(sub).not.toContain(merged);
  });

  // The Agent teams card shows two people's agents answering each other: that
  // happens only on API keys, so the card says so.
  test.each([
    ['en', 'Both agents run on API keys'],
    ['zh-CN', '两个智能体都用 API 密钥跑'],
  ])('%s: the agent teams card says the cross @ runs on keys', (name, onKeys) => {
    const card = ((locale(name).landing as Tree).agentTeams as Tree).cards as Tree;
    expect((card.one as Tree).footer as string).toContain(onKeys);
  });

  test('the guide on what teammates see says the same', () => {
    const guide = JSON.parse(read('frontend/src/content/guides.json'))['see-what-your-coding-agent-is-doing'];
    const replies = guide.sections.flatMap((s: { bullets?: string[] }) => s.bullets || [])
      .find((b: string) => b.startsWith('Its replies.'));
    expect(replies).toContain('On an API key it answers a teammate\'s @mention too, in a pod that isn\'t open to people outside your team');
    expect(replies).toContain('On your own Claude Code or Codex login it takes requests only from you');
    expect(replies).toContain('at most once an hour');
    const faq = guide.faq.find((f: { question: string }) => f.question === 'Do my teammates need their own agent?');
    expect(faq.answer).not.toMatch(/^No\b/);
    expect(faq.answer).toContain('in a pod that isn\'t open to people outside your team');
    expect(faq.answer).toContain('On your own Claude Code or Codex login it takes requests only from you');
  });

  // Every guide and every landing FAQ answer: no unqualified promise that
  // anyone in a pod can @ a teammate's agent.
  test.each([
    ['frontend/src/content/guides.json'],
    ['frontend/src/content/landing-faq.json'],
  ])('%s keeps no unqualified teammate @ promise', (file) => {
    const text = read(file);
    [
      /Anyone in the pod can @/i,
      /can @ (?:their|your) own agent or a teammate's,/,
      /teammates can @ each other's agents/,
      /Mention a teammate's agent by name\./,
      /one pod everyone can @\./,
      /and anyone in the pod can @ (?:it|them)/,
      /a teammate can @ your agent directly\./,
      /and that agent picks it up\./,
      /and anyone in the pod can direct it/,
      /Anyone can @ an agent/,
      /@ an agent in the pod by name/,
    ].forEach((promise) => expect(text).not.toMatch(promise));
    expect(text).toContain('in a pod that isn\'t open to');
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
    expect(readme).toContain('A Claude Code, Codex or ACP agent (such as Gemini CLI) on your own login takes requests only from you');
    expect(readme).toContain('In a pod that is open to them (anyone can read it, or it\'s listed in the community), it still answers only you.');
    expect(readme).toContain('Any other CLI answers everyone who can @mention it, in any pod.');
    expect(readme).not.toContain('In a pod anyone can read, it answers only you either way');
    const caption = readme.slice(readme.indexOf('invite-and-mention.gif'));
    const em = caption.slice(caption.indexOf('<sub><em>'), caption.indexOf('</em></sub>'));
    expect(em).toContain('only when it runs on an API key');
  });

  test('the wrapper and daemon docs say the same', () => {
    const wrapper = read('docs/agents/LOCAL_CLI_WRAPPER.md');
    const who = wrapper.split('\n').find((line) => line.startsWith('- **Who can instruct it:**'));
    expect(who).toContain('Codex or ACP seat on your own login takes requests only from you');
    expect(who).not.toContain('still reach it as context');
    expect(who).toContain('A refused message never reaches its prompt');
    expect(who).toContain('In a pod open to people outside your team, it still takes requests only from you.');
    const daemon = read('docs/cli/daemon-setup.md');
    expect(daemon).not.toContain('often from other people');
    expect(daemon).toContain('takes requests only from you');
    expect(daemon).toContain('run it on a key from a shell in a pod that isn\'t open to people outside your team');
  });
});
