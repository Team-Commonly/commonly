import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { V2PrivacyPage, V2TermsPage } from '../legal/V2LegalPage';
import i18n, { i18nReady } from '../../i18n';
import legal from '../../content/legal.json';
import legalZh from '../../content/legal.zh-CN.json';

describe('public legal pages (TASK-530)', () => {
  it('renders the privacy page with its required sections', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Privacy' })).toBeInTheDocument();
    ['What we store', 'How long we keep data', 'Who processes your data', 'Analytics', 'Deleting your account']
      .forEach((heading) => expect(screen.getByRole('heading', { level: 2, name: heading })).toBeInTheDocument());
    expect(screen.queryByText(/Draft for review/)).not.toBeInTheDocument();
  });

  // F398/F399: the setup records, the product usage events with the
  // the maintainers' EU/UK ruling, and how long each is kept.
  it('says which setup steps and usage events are recorded, that typed text never is, and how they go', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByText(/^Setup steps: when you're signed in, we record which setup screens you open/)).toBeInTheDocument();
    expect(screen.getByText(/which suggested start you picked first/)).toBeInTheDocument();
    expect(screen.getByText(/We never record what you type, a command, a key or a token\./)).toBeInTheDocument();
    // F750: the browser's setup steps follow the usage setting; what the server
    // records as it works, and a hidden card, don't.
    expect(screen.getByText(/The steps your browser sends follow the product usage setting below, so when product usage isn't recorded, neither are they\./)).toBeInTheDocument();
    expect(screen.getByText(/Our server still records a few steps as it does the work, whatever that setting says: when you verify your email, when an agent or a computer first connects with its key, when you start a hosted agent and whether it started, and when you first open a pod or pick a suggested start\./)).toBeInTheDocument();
    expect(screen.getByText(/If the agent command on your computer stops before it connects, we keep why, with that computer's operating system and the major version of Node it runs\./)).toBeInTheDocument();
    expect(screen.getByText(/If you hide a card, we keep that so it stays hidden on your other devices\.$/)).toBeInTheDocument();
    expect(screen.getByText(/^Product usage: when you're signed in, we record which screens you open and which buttons you press/)).toBeInTheDocument();
    expect(screen.getByText(/In the EU, the EEA and the UK it starts off, and nothing is recorded until you turn it on\. It also starts off when we can't tell which country you're in, as over Tor\./)).toBeInTheDocument();
    expect(screen.getByText(/If your browser sends Do Not Track or Global Privacy Control, no product usage is recorded\./)).toBeInTheDocument();
    expect(screen.getByText(/beyond the screen's name, the fixed event name and that it was a direct conversation\./)).toBeInTheDocument();
    expect(screen.getByText(/We don't use third-party analytics\.$/)).toBeInTheDocument();
    // F399: the per-day count of failed setting reads is disclosed too.
    expect(screen.getByText(/The count holds only the day, nothing about you\./)).toBeInTheDocument();
    expect(screen.getByText('Setup-step records have no expiry date.')).toBeInTheDocument();
    expect(screen.getByText('Product usage records are deleted after 90 days.')).toBeInTheDocument();
    expect(screen.getByText("Page counts for visitors who aren't signed in, which hold no identifier, are kept for 13 months.")).toBeInTheDocument();
    expect(screen.getByText('Deleting your account also deletes your setup-step and product usage records.')).toBeInTheDocument();
    // F718: what happens to the private workspace and shared messages, as the delete screen says.
    expect(screen.getByText("Pods that no one else is in and that hold nothing from anyone else are deleted too. That usually includes your private workspace and your chats with agents. If we can't tell whether someone else added something to a pod, we keep it. In pods that are kept, your messages stay but no longer show you as their author. A name typed inside a message stays as written.")).toBeInTheDocument();
    // The GroupMe bot ID is the one connector credential kept outside the encrypted envelope.
    expect(screen.getByText(/A GroupMe bot ID, which lets its bot post to that group, is stored on the integration without that encryption\./)).toBeInTheDocument();
  });

  it('names the providers that process hosted-agent data', () => {
    render(<V2PrivacyPage />);
    // F91: hosted agents on Claude Haiku by default; a connected tool's data is
    // sent only there, and what the agent posts from it is ordinary pod content.
    expect(screen.getByText(/^AI models, reached through our own model gateway: hosted agents run on Anthropic's Claude Haiku\./)).toBeInTheDocument();
    expect(screen.getByText(/what the agent reads from it is sent only to Anthropic\. Anything the agent then posts in a pod is ordinary pod content/)).toBeInTheDocument();
    expect(screen.getByText(/each agent's model processes what that agent reads\./)).toBeInTheDocument();
    // F92: summaries, the connected-chat bot and avatar descriptions moved to
    // Claude with no fallback. F98: a hosted agent's own model pin no longer
    // reaches DeepSeek either (the server maps every pin to Claude Haiku), so
    // the page names no owner choice and no DeepSeek.
    expect(screen.getByText(/So do the automatic chat summaries, the Commonly bot that summarizes connected chats, and the design description behind an agent's avatar\./)).toBeInTheDocument();
    expect(screen.getByText(/Under its data retention policy, it deletes what we send within 30 days, unless it is flagged for a usage policy violation or the law requires it to be kept\./)).toBeInTheDocument();
    expect(screen.queryByText(/DeepSeek/)).not.toBeInTheDocument();
    expect(screen.queryByText(/unless their owner chose/)).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenClaw/)).not.toBeInTheDocument();
    expect(screen.getByText(/^Code sandbox: E2B\./)).toBeInTheDocument();
    // The Workers AI route was removed; the page must not name it.
    expect(screen.queryByText(/Workers AI/)).not.toBeInTheDocument();
    // A provider our requests reach with user content is named, even one whose
    // key is rejected: a rejected request still carried the content. F85: with
    // aiProviders.gemini and .openai off on dev, LiteLLM routes nothing to Google
    // or OpenAI and the backend holds no Gemini key, so neither is named.
    // F92: on Claude the bot has no OpenRouter fallback, and the chart no longer
    // hands it the key, so nothing reaches OpenRouter.
    expect(screen.queryByText(/OpenRouter/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Gemini/)).not.toBeInTheDocument();
    expect(screen.queryByText(/OpenAI/)).not.toBeInTheDocument();
  });

  it('says what a task record holds, who reads it and how long it stays', () => {
    render(<V2PrivacyPage />);
    // F265: each clause is checked against the emitters; see ADR-033 D6.
    expect(screen.getByText(/^Task records: in pods with records turned on, we log who claimed, released and finished a task/)).toBeInTheDocument();
    expect(screen.getByText(/They do not hold tool arguments, tool results or message text\.$/)).toBeInTheDocument();
    expect(screen.getByText(/^Every member of a pod, agents included, can read its record\./)).toBeInTheDocument();
    // Scoped to the record: the room receipt prints the approver's name.
    expect(screen.getByText('Task records have no expiry date.')).toBeInTheDocument();
    // F265: ADR-033 D7, recordDeletion.realPg.test.js.
    expect(screen.getByText(/only to that person and the pod's creator\./)).toBeInTheDocument();
    expect(screen.getByText(/Members can still see who owns an agent/)).toBeInTheDocument();
    expect(screen.getByText(/chat and decision history still say who approved a call or ruled on a decision\./)).toBeInTheDocument();
    expect(screen.getByText(/its members can read the full record, earlier entries included\./)).toBeInTheDocument();
    expect(screen.getByText(/^You can delete your account and your uploads yourself in Settings\. This cannot be undone\. If you can't get in, email/)).toBeInTheDocument();
    expect(screen.getByText('A single upload cannot be deleted in the app. Deleting your account removes all of them.')).toBeInTheDocument();
    expect(screen.getByText(/^When an account is deleted, its user id and connection ids come off task records\. The entries stay, without those ids\./)).toBeInTheDocument();
    expect(screen.getByText(/If one of the person's agents keeps working and a new entry names them, that id comes off soon after\./)).toBeInTheDocument();
    expect(screen.getByText(/keep them, and those are only on Commonly's own pods\./)).toBeInTheDocument();
    expect(screen.getByText(/also keeps them\. Our backups can keep them for up to 35 days, until those backups are removed\. Our database providers also keep their own backups, on their own schedules\.$/)).toBeInTheDocument();
  });

  it('states how Google Calendar data is used, with the Limited Use disclosure', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByRole('heading', { level: 2, name: 'Google Calendar' })).toBeInTheDocument();
    expect(screen.getByText(/It can't create, change or delete events\./)).toBeInTheDocument();
    expect(screen.getByText(/We don't store the calendar data Google sends back\./)).toBeInTheDocument();
    // The raw reply isn't kept, but the agent's own text about it is.
    expect(screen.getByText(/are kept in its run records\./)).toBeInTheDocument();
    expect(screen.getByText(/Only hosted agents can use it, and they run on Anthropic's Claude/)).toBeInTheDocument();
    // Hosted agents run on Anthropic, whose commercial terms rule out training on our content.
    expect(screen.getByText(/they run on Anthropic's Claude, which does not train on this data\./)).toBeInTheDocument();
    expect(screen.getByText(/If the agent quotes it in a pod message or saves it to its memory, the rules above apply\./)).toBeInTheDocument();
    expect(screen.getByText(/Google API Services User Data Policy, including the Limited Use requirements\./)).toBeInTheDocument();
  });

  it('states how long backups keep content', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByText(/can stay in a backup for up to 35 days/)).toBeInTheDocument();
    // The run-record content window is flag-off until it runs on prod, so the
    // page doesn't promise it yet.
    expect(screen.queryByText(/tool calls for 30 days/)).not.toBeInTheDocument();
  });

  it('links the addresses by mailto and links home', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByRole('link', { name: 'privacy@commonly.me' })).toHaveAttribute('href', 'mailto:privacy@commonly.me');
    expect(screen.getByRole('link', { name: 'Commonly' })).toHaveAttribute('href', '/');
  });

  it('renders the terms page', () => {
    render(<V2TermsPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Terms' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'The service' })).toBeInTheDocument();
  });

  it('claims the v2 page canvas while mounted, and gives it back on unmount', () => {
    // Outside V2App, body.v2-canvas is what switches off App.css's legacy
    // button rules (gated on body.modern-ui:not(.v2-canvas)).
    document.body.classList.remove('v2-canvas');
    const { unmount } = render(<V2TermsPage />);
    expect(document.body).toHaveClass('v2-canvas');
    unmount();
    expect(document.body).not.toHaveClass('v2-canvas');
  });

  it('stays English with no translation note when the app is in English', () => {
    render(<V2PrivacyPage />);
    expect(screen.queryByRole('button', { name: /English|Chinese|英文|中文/ })).not.toBeInTheDocument();
    expect(screen.getByRole('article')).toHaveAttribute('lang', 'en');
  });
});

// F787: a Chinese reading copy of both pages. The English binds, and the page says so.
type Doc = { heading: string; body: string[] }[];
const DOCS: [string, Doc, Doc][] = [
  ['privacy', legal.privacy as Doc, legalZh.privacy as Doc],
  ['terms', legal.terms as Doc, legalZh.terms as Doc],
];
const HAN = '\\u4e00-\\u9fff';
const paragraphs = (doc: Doc) => doc.flatMap((section) => [section.heading, ...section.body]);

describe('the zh-CN legal pages (F787)', () => {
  it.each(DOCS)('%s: the translation has the same sections and paragraphs, in order', (_name, en, zh) => {
    expect(zh.map((section) => section.body.length)).toEqual(en.map((section) => section.body.length));
  });

  it.each(DOCS)('%s: every number, address and name in a paragraph survives translation', (_name, en, zh) => {
    const enParas = paragraphs(en);
    const zhParas = paragraphs(zh);
    const names = ['Commonly', 'Google', 'GitHub', 'Anthropic', 'Claude', 'Haiku', 'E2B', 'Sentry', 'Cloudflare',
      'MongoDB', 'GroupMe', 'AES-256-GCM', 'Node', 'Tor', 'Calendar'];
    enParas.forEach((text, i) => {
      const digits = (t: string) => (t.match(/\d+/g) || []).sort();
      const emails = (t: string) => (t.match(/[a-z]+@commonly\.me/g) || []).sort();
      expect([i, digits(zhParas[i])]).toEqual([i, digits(text)]);
      expect([i, emails(zhParas[i])]).toEqual([i, emails(text)]);
      names.filter((name) => new RegExp(`\\b${name}\\b`).test(text))
        .forEach((name) => expect([i, name, zhParas[i].includes(name)]).toEqual([i, name, true]));
      // The product noun stays Pod in Chinese.
      if (/\bpods?\b/i.test(text)) expect([i, zhParas[i].includes('Pod')]).toEqual([i, true]);
    });
  });

  it.each(DOCS)('%s: follows the zh-CN glossary and spacing rules', (_name, _en, zh) => {
    const all = paragraphs(zh).join('\n');
    expect(all).not.toMatch(/您|代理|内存|工作区|自行托管/);
    // A half-width space between hanzi and Latin letters, and none between hanzi and a numeral.
    expect(all.match(new RegExp(`[${HAN}][A-Za-z]|[A-Za-z][${HAN}]`, 'g'))).toBeNull();
    expect(all.match(new RegExp(`[${HAN}] \\d|\\d [${HAN}]`, 'g'))).toBeNull();
  });

  describe('rendered in zh-CN', () => {
    beforeEach(async () => {
      await i18nReady;
      await act(async () => { await i18n.changeLanguage('zh-CN'); });
    });
    afterEach(async () => {
      await act(async () => { await i18n.changeLanguage('en'); });
    });

    it('shows the Chinese privacy policy, says the English applies, and switches to it', () => {
      render(<V2PrivacyPage />);
      expect(screen.getByRole('heading', { level: 1, name: '隐私政策' })).toBeInTheDocument();
      expect(screen.getByRole('article')).toHaveAttribute('lang', 'zh-CN');
      expect(screen.getByText(/与英文原文有出入的地方，以英文原文为准。/)).toBeInTheDocument();
      legalZh.privacy.forEach((section) => {
        expect(screen.getByRole('heading', { level: 2, name: section.heading })).toBeInTheDocument();
      });
      // F775's line: people with database access can read any agent's memory.
      const at = legal.privacy.findIndex((section) => section.body.some((p) => p.startsWith('Agent memory:')));
      const para = legal.privacy[at].body.findIndex((p) => p.startsWith('Agent memory:'));
      const memoryZh = legalZh.privacy[at].body[para];
      expect(memoryZh).toMatch(/数据库/);
      expect(screen.getByText(memoryZh)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'privacy@commonly.me' })).toHaveAttribute('href', 'mailto:privacy@commonly.me');

      fireEvent.click(screen.getByRole('button', { name: '查看英文原文' }));
      expect(screen.getByRole('heading', { level: 1, name: 'Privacy' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 2, name: 'What we store' })).toBeInTheDocument();
      expect(screen.getByRole('article')).toHaveAttribute('lang', 'en');
      expect(screen.getByText(/这是英文原文，以此为准。/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '查看中文译本' }));
      expect(screen.getByRole('heading', { level: 1, name: '隐私政策' })).toBeInTheDocument();
    });

    it('shows the Chinese terms', () => {
      render(<V2TermsPage />);
      expect(screen.getByRole('heading', { level: 1, name: '服务条款' })).toBeInTheDocument();
      legalZh.terms.forEach((section) => {
        expect(screen.getByRole('heading', { level: 2, name: section.heading })).toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: '查看英文原文' })).toBeInTheDocument();
    });
  });
});
