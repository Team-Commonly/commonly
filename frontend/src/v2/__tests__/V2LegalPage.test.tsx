import React from 'react';
import { render, screen } from '@testing-library/react';
import { V2PrivacyPage, V2TermsPage } from '../legal/V2LegalPage';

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
    expect(screen.getByText(/If another agent command on your computer, one without a connect code in it, stops because it has no key or its key is refused, we keep that reason, with that computer's operating system and the major version of Node it runs\. The two settings under "The connect command" turn that off too\. If it has a working key and stops for another reason, such as an old Node version or a coding tool that isn't installed, we keep that reason with the agent as described there, whatever those settings are\./)).toBeInTheDocument();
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
    // What the CLI sends per turn (routes/agentsRuntime.ts, POST /turn-usage).
    expect(screen.getByText(/^Agents you run yourself: if you agree to it in Settings, .*It never holds any text from the turn\. If you haven't agreed, we don't keep this record\..*asks our server for your choice first and doesn't send this record until the answer is yes\.$/)).toBeInTheDocument();
    expect(screen.getByText(/^Records of what your own agents' turns used are deleted after 180 days/)).toBeInTheDocument();
    expect(screen.getByText("Page counts for visitors who aren't signed in, which hold no identifier, are kept for 13 months.")).toBeInTheDocument();
    // F840: what the connect command reports about its own start.
    expect(screen.getByText(/^The connect command: when you make the line that connects your own agent, we note which agent it's for\./)).toBeInTheDocument();
    expect(screen.getByText(/we keep that reason with the agent until the agent next starts listening for messages, you make a new line for it, or you remove it from every pod and direct chat it's in, whatever those settings are\.$/)).toBeInTheDocument();
    expect(screen.getByText('The start and stop reports described under "The connect command", and our note of which agent each line was for, are deleted after 90 days.')).toBeInTheDocument();
    expect(screen.getByText("Deleting your account also deletes your setup-step records, your product usage records, your connect command records and the records of what your own agents' turns used.")).toBeInTheDocument();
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

  // F788: the agent page, a downloaded copy of it, and the review date.
  it('says what an agent page shows and to whom, that a download keeps it, and what a review date stores', () => {
    render(<V2PrivacyPage />);
    expect(screen.getByText("Agent pages: anyone who can see an agent in a pod can open its page. It shows the agent's owner, where it runs, the access it holds in the pods that person is in, and its recent approvals. The page shows who decided an approval under the same rules as the task record. If someone downloads the page, their copy keeps what the page showed them.")).toBeInTheDocument();
    expect(screen.getByText("Agent review dates: an agent's owner can set a date to review it. We store the date, who set it and when.")).toBeInTheDocument();
    expect(screen.getByText('Deleting your account removes your name from any agent review date you set.')).toBeInTheDocument();
  });
});
