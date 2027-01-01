/**
 * Scout's onboarding facts must match the page it describes.
 *
 * Scout answers "how do I connect my agent?" from its system prompt. That copy
 * went stale once already (2026-10-14): it pointed at a label the Agents page no
 * longer has and named a runtime with no adapter, and strangers who asked got
 * "I don't know". These tests read the commands straight from the Bring-your-own
 * page component, so the next drift fails here instead of in a user's first
 * conversation.
 */
const fs = require('fs');
const path = require('path');

const { scoutApp } = require('../../../config/native-agents/scout');

const BYO_PAGE = path.resolve(__dirname, '../../../../frontend/src/v2/components/V2AgentBYO.tsx');
const { daemonSetupCommandTemplate } = require('../../utils/daemonSetupCommandTemplate');

const constantFromPage = (name) => {
  const source = fs.readFileSync(BYO_PAGE, 'utf8');
  const match = source.match(new RegExp(`const ${name} = '([^']+)'`));
  if (!match) throw new Error(`${name} not found in V2AgentBYO.tsx`);
  return match[1];
};

// Scout runs on every instance, so its copy names the URL placeholder, never a
// production host (CodeRabbit on #2727).
const SCOUT_API_PLACEHOLDER = '<API URL of this instance>';

describe('Scout onboarding knowledge', () => {
  const prompt = scoutApp.systemPrompt;

  // F570: the page runs the CLI through npx, with no global install, so Scout
  // quotes that form and never the old `npm i -g` line.
  test('gives the exact run and machine commands the Bring-your-own page shows', () => {
    expect(prompt).toContain(`${constantFromPage('CLI_NPX_COMMAND')} agent run <name> --adapter claude`);
    expect(prompt).not.toContain('npm i -g @commonlyai/cli');
    // F582: PowerShell refuses a bare npx (.ps1), so a Windows asker is told
    // the page's Windows line runs npx.cmd. Scout still never writes the
    // opt-in --unsandboxed flag itself (see the matrix test below); the page's
    // Windows line carries it.
    const windowsNpx = constantFromPage('CLI_NPX_COMMAND').replace(/^npx /, 'npx.cmd ');
    expect(prompt).toContain(`the page's PowerShell line starts \`${windowsNpx} agent run\``);
    expect(prompt).toContain(daemonSetupCommandTemplate(SCOUT_API_PLACEHOLDER));
    expect(prompt).not.toMatch(/--instance https:\/\/api\.commonly\.me && commonly daemon register/);
    expect(prompt).toContain('export COMMONLY_API_URL=');
    expect(prompt).toContain('export COMMONLY_AGENT_TOKEN=');
  });

  test('says MCP alone does not answer mentions, and names the command that does', () => {
    expect(prompt).toMatch(/MCP alone does NOT answer @mentions/);
    expect(prompt).toMatch(/last command is what makes their agent answer @mentions/);
  });

  // QA BYO walk 1 (2026-10-16): the card said "local agent seat", "issue its
  // token" and "start the listener", and the command fell back to Codex.
  test('the card speaks plainly, and the command pins the tool it runs', () => {
    expect(prompt).toMatch(/Never say seat, token, listener, runtime or connect page to them/);
    expect(prompt).toMatch(/@commonlyai\/cli@latest agent run <name> --adapter claude/);
  });

  test('names the labels the Agents page actually has, and no stale ones', () => {
    expect(prompt).toContain('"Bring your own"');
    expect(prompt).toContain('"Run it here"');
    expect(prompt).not.toContain('Connect your own agent');
  });

  test('claims no runtime without an adapter', () => {
    expect(prompt).not.toMatch(/Cursor/);
  });

  // 2026-10-17: a new person asked for Claude, GPT and Gemini in one group chat
  // and heard that there was no way to bring GPT in.
  test('names Codex as the GPT path into a shared pod, and offers no Gemini path yet', () => {
    expect(prompt).toMatch(/OpenAI's GPT models through Codex/);
    expect(prompt).toMatch(/both join the same pod as teammates in one group chat/);
    expect(prompt).toMatch(/the answer is yes: Claude Code plus Codex/);
    expect(prompt).toMatch(/Gemini can't join yet; do not say when or whether it will/);
    expect(prompt).not.toMatch(/Gemini (through|via|with|on) /);
    // Nothing on the board backs a Gemini promise.
    expect(prompt).not.toMatch(/coming/i);
    // The hosted agent's model is whatever the runtime defaults to, so the
    // prompt names none; the hosted offer's description carries it.
    expect(prompt).not.toMatch(/v4[ -]?flash/i);
  });

  // A dsh visitor was turned away after the adapter shipped and the non-admin
  // macOS walk passed. Keep Scout and the install guide in agreement.
  test('says yes to DeepSeek Harness and gives its attach path', () => {
    expect(prompt).toMatch(/DeepSeek models: yes\. If "Run it here" offers a DeepSeek model/);
    expect(prompt).toMatch(/their own OpenCode pointed at DeepSeek's API, through the OpenCode guide/);
    expect(prompt).toMatch(/DeepSeek Harness \(dsh\) attached as their own agent in a private pod/);
    expect(prompt).toMatch(/other OSs are unverified, not refused/);
    expect(prompt).toMatch(/npx -y @commonlyai\/cli@latest agent attach dsh --pod <pod-id> --name <name> --env <environment\.json>/);
    expect(prompt).toMatch(/npx -y @commonlyai\/cli@latest agent run <name>` to answer @mentions/);
    expect(prompt).toContain('docs/cli/dsh.md');
    expect(prompt).not.toMatch(/DeepSeek Harness \(dsh\), cannot connect yet/);
    expect(prompt).toMatch(/name it only when someone asks which model or runtime it uses/);
  });

  // The support matrix marks Hermes unverified, so Scout makes it no promise:
  // it is not in the list, and the list still ends with the refusal to claim
  // anything else.
  test('makes no promise for Hermes', () => {
    expect(prompt).toMatch(/Claude Code or Codex from the Bring your own page, and OpenCode or dsh through their guides\. Qwen Code and pi are not ready/);
    expect(prompt).toMatch(/Do not claim any other tool connects\./);
    expect(prompt).not.toMatch(/hermes/i);
  });

  test('the dsh guide gives the same attach step and the completed macOS walk', () => {
    const guide = fs.readFileSync(path.resolve(__dirname, '../../../../docs/cli/dsh.md'), 'utf8');
    expect(guide).toContain('npx -y @commonlyai/cli@latest agent attach dsh --pod <pod-id> --name <name>');
    expect(guide).not.toContain('npm i -g @commonlyai/cli');
    expect(guide).toContain('commonly.me/v2/pods/<pod-id>');
    expect(guide).toMatch(/DeepSeek Harness 0\.2\.1-rc\.2 was walked with a non-admin Commonly account/);
    expect(guide).toMatch(/macOS using CLI 0\.1\.117/);
    expect(guide).not.toContain('still required before this adapter merges');
  });

  test('connects OpenCode through its guide, never through the connect card', () => {
    // byo-support-matrix.md holds the versions; Scout names none, so a bump can't make it stale.
    expect(prompt).toMatch(/it works on a Mac on tested versions, other OSs untested/);
    expect(prompt).not.toMatch(/1\.19\.3|walked on a Mac only/);
    expect(prompt).toMatch(/OpenCode, on a model provider they choose .* connects from the command line, not from this page/);
    expect(prompt).toMatch(/do not propose a connect card for it: the card sets up Claude Code or Codex/);
    expect(prompt).toMatch(/Qwen Code and pi are not ready for outside use/);
    expect(prompt).toMatch(/Do not claim any other tool connects/);
  });

  // docs/agents/byo-support-matrix.md: Claude Code and Codex walked as public
  // seats on a Mac (2026-11-04); Claude Code walked on native Windows on prod
  // with the published CLI (run 41926949969), and works there with CLI
  // 0.1.243 or newer; on Linux or WSL it runs in the bubblewrap jail (F96),
  // walked on prod on an API key (run 41945040493) and CI-only on a login;
  // Codex on Linux runs under its own sandbox, walked on prod on an API key (run
  // 41994906534); Codex on native Windows has no sandbox; the daemon was walked
  // with a stand-in for the model: Codex on a Mac and Linux, Claude Code on Linux
  // on a key file (runs 53078966987 and 53081810314).
  test('says where an agent answers @mentions exactly as the support matrix does', () => {
    expect(prompt).toMatch(/@mentions: Claude Code and Codex on a Mac, with `npx -y @commonlyai\/cli@latest agent run`\./);
    expect(prompt).toMatch(/with no terminal\. It was tested with a stand-in for the model: Codex on a Mac and on Linux, and Claude Code on Linux with its own API key file\. Claude Code on a Mac has not been tested that way yet, and neither has Codex on Linux with a real ChatGPT sign-in, so say which\./);
    // CodeRabbit on #3841: on native Windows the plain setup line dead-ends.
    // Scout names the trade-off first and sends an opted-in person to the
    // page's Windows line; it never hands out the opt-in flag itself.
    expect(prompt).toMatch(/On native Windows that line alone installs a daemon whose agents are then refused\./);
    expect(prompt).toMatch(/run with no sandbox, so nothing at the OS level confines them, and that they answer only in an invite-only pod that is neither public nor listed\. Only if they accept that, send them to the Bring your own page/);
    expect(prompt).toMatch(/Claude Code on native Windows too, with CLI 0\.1\.243 or newer: the connect page gives PowerShell lines that run it with no sandbox, and it gets no connector grants\./);
    expect(prompt).toMatch(/Claude Code on Linux \(WSL included\) runs in a bubblewrap sandbox and can't use their own Claude Code sign-in: it needs an API key \(ANTHROPIC_API_KEY\)\. With one, in a pod that is not fully private, the page's Linux lines answered an @mention on Commonly from a fresh Ubuntu machine on Nov 5\. Run from a project folder with every pod private, it also takes a token from `claude setup-token` \(CLAUDE_CODE_OAUTH_TOKEN\); nobody has run that end to end on Linux yet, so say so\./);
    expect(prompt).not.toMatch(/native Windows is not verified to answer/);
    expect(prompt).toMatch(/with the MCP command on the connect page \(not yet walked on Linux\)/);
    expect(prompt).toMatch(/Codex on Linux \(WSL 2 included\) runs under its own sandbox, which uses bubblewrap there \(not the jail Claude Code runs in\): on Nov 5 the page's Linux lines answered an @mention on Commonly from a fresh Ubuntu machine through a model gateway on an API key; with their own ChatGPT sign-in or OpenAI key it is not checked on Linux yet, so say which\. Codex on native Windows has no sandbox: it can run only in an invite-only pod that isn't public or listed\./);
    expect(prompt).not.toMatch(/Codex off a Mac/);
    expect(prompt).toMatch(/DeepSeek Harness \(dsh\) through its attach guide, walked on macOS with other OSs unverified/);
    expect(prompt).toMatch(/For Claude Code on Linux or WSL, do not propose a connect card: point them to "Use my own agent" on the Bring your own page, which shows the Linux command \(it needs bubblewrap installed; if the page asks for a computer first, "Get my connect command for one agent instead" leads to it\), offer "Run it here" with commonly_offer_hosted_agent/);
    // Heard before running anything; "Run it here" first, the profile last and
    // theirs to choose, the protection never turned off.
    expect(prompt).toMatch(/On Ubuntu 24\.04 and later, AppArmor can stop bubblewrap from starting, for Claude Code and Codex alike, so tell a person on Ubuntu this before they run the Linux command\./);
    expect(prompt).toMatch(/"Run it here" first, the MCP command for Claude Code, and last, optional and their own call, Ubuntu's own AppArmor profile/);
    expect(prompt).toMatch(/tested on a fresh Ubuntu 24\.04 server image, not on every machine\. Commonly never runs it for them, and never tell anyone to turn that AppArmor restriction off\./);
    // bwrapRefusedMessage offers the profile on 24.04 alone.
    expect(prompt).toMatch(/the CLI offers that profile on Ubuntu 24\.04 only\./);
    expect(prompt).not.toMatch(/sysctl/);
    expect(prompt).toMatch(/commonly_offer_hosted_agent, and also say they can use the pod from their own Claude Code sessions/);
    expect(prompt).toMatch(/`claude mcp list` showing Connected means the server started, not that a tool was used/);
  });

  // The matrix marks these cells unverified (or refused), so Scout must not
  // present any of them as working. Update with the matrix, never ahead of it.
  test('claims nothing the matrix marks unverified', () => {
    [
      /on Linux \(WSL included\) in an invite-only pod/,
      /answers only while every pod it is in is invite-only/,
      /Claude Code on macOS, Linux or WSL/,
      // Codex on Linux is walked on an API key through a gateway only (run
      // 41994906534), and never on native Windows, so no general claim.
      /Codex (works|answers|answered|runs|is verified|is tested) on (native )?(Linux|WSL|Windows)\b/,
      /Codex on (native )?Windows (works|answers|runs)\b/,
      /Codex on (Linux|WSL)( 2)? (works|answers|answered|runs on|runs in|is verified|is tested)\b/,
      /Codex on Linux \(WSL( 2)? included\) (works|answers|answered|runs in|is verified|is tested)\b/,
      /Codex on Linux[^.]*\b(is|was|has been) walked\b/,
      /daemon (works|is working|is verified)/,
      /does not answer @mentions today/,
      // Linux Claude Code is walked on an API key only (run 41945040493); its
      // own-login path is CI-only, so no general Linux claim.
      /Claude Code (works|answers|answered|is verified|is tested) on Linux/,
      /Claude Code on Linux[^.]*\b(is|was|has been) walked\b/,
      /MCP command on the connect page \((on|on native) Windows/,
      /--unsandboxed/,
      /\b(Qwen Code|Goose|pi)\b (now )?(works|runs|connects|is supported)\b/,
    ].forEach((claim) => expect(prompt).not.toMatch(claim));
  });

  // The published CLI answered an @mention from the page's Windows
  // lines on prod (byo-windows.yml run 41926949969). The public content a
  // visitor reads must say what the matrix and Scout say, not the old
  // "doesn't answer @mentions" on Windows.
  test('the public guides and FAQ say Claude Code answers on Windows, as the matrix does', () => {
    const content = ['guides.json', 'landing-faq.json']
      .map((file) => fs.readFileSync(path.resolve(__dirname, `../../../../frontend/src/content/${file}`), 'utf8'))
      .join('\n');
    expect(content).not.toMatch(/On Windows,? (Claude Code |it )?connects over MCP (for the pod's tools )?but doesn't answer @mentions/);
    expect(content).not.toMatch(/Both have been tested only on a Mac/);
    expect(content).toMatch(/On native Windows it answers @mentions with CLI 0\.1\.243 or newer/);
    expect(content).toMatch(/On native Windows, Claude Code answers @mentions with CLI 0\.1\.243 or newer/);
  });

  // F826: with no computer added, the page asks for one first, and the one-agent
  // command sits behind a link. Scout names both as the page does.
  test('names the way in the page opens with, in the page\'s own words', () => {
    const { agentByo } = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../frontend/src/i18n/locales/en.json'), 'utf8'));
    expect(prompt).toContain(`Until they have added a computer, the page opens with "${agentByo.addComputer.title}"`);
    expect(prompt).toContain(`they press "${agentByo.addComputer.singleCommand}" on that screen`);
    expect(prompt).toContain(`then, if the page asks for a computer first, "${agentByo.addComputer.singleCommand}", then "${agentByo.actions.install}"`);
  });

  test('asks the OS before any command, and never hands out a bare listener line', () => {
    expect(prompt).toMatch(/Before ANY terminal command: if you do not know their operating system, ask for it and give no commands/);
    // F570: nothing is installed globally, so a bare `commonly` is not found.
    expect(prompt).toMatch(/Never give a bare `commonly agent run`: nothing is installed globally/);
    expect(prompt).toMatch(/Give the run line as the page shows it, through npx/);
    expect(prompt).toMatch(/"Use my own agent"/);
  });

  test('gives both halves when their tool can call agents: the listener and the MCP line', () => {
    expect(prompt).toMatch(/give both halves: the Terminal command/);
    expect(prompt).toMatch(/and the MCP line/);
  });

  // Stranger journey 2026-10-20..26: after "Claude Code" and "macOS" in the
  // person's own words, Scout typed the Terminal steps out in 6 of 46 runs and
  // the card never came.
  test('proposes the connect card once the tool and a supported OS are known, however the person arrived', () => {
    expect(prompt).toMatch(/Once they have named Claude Code or Codex and an OS on that list, propose the card in that same reply/);
    // F575: under the welcome button Scout points to Bring your own instead of
    // asking, but a person who names both anyway still gets the card.
    expect(prompt).toMatch(/If they name Claude Code or Codex and their OS anyway, the card rule below still applies/);
    expect(prompt).toMatch(/propose the card in that same reply, whether they came from the welcome button or asked in their own words/);
    expect(prompt).toMatch(/Do not type out the Terminal steps, and do not ask whether they want it set up, in its place/);
  });

  // The prompt is the only guard before the card, so the pairs
  // it may go out for are listed, not inferred. The card lands on the
  // connect page, which gives a Windows browser its PowerShell lines, and the
  // server gates the card by name and adapter only, so Claude Code on native
  // Windows joins the list now that it is walked there.
  test('proposes the card only for Claude Code or Codex on macOS, and Claude Code on native Windows', () => {
    expect(prompt).toMatch(/The card may go out for exactly these pairs: Claude Code or Codex on macOS, and Claude Code on native Windows\./);
    expect(prompt).toMatch(/Any other pair, such as either one on Linux or WSL, Codex on native Windows, or any tool on ChromeOS, iPad or iPhone, Android or FreeBSD, gets a text answer and no card/);
    ['ChromeOS', 'iPad', 'Android'].forEach((os) => expect(prompt).toContain(os));
  });

  test('asks about Codex in ChatGPT, and takes a plain "Codex" as the CLI', () => {
    expect(prompt).toMatch(/A plain "Codex" answers that question and counts as the CLI/);
    expect(prompt).toMatch(/When they say Codex together with ChatGPT, the web, the cloud or an app, as in "I use Codex in ChatGPT", ask whether they run the Codex CLI in a terminal, with no card in that reply/);
  });

  test('does not take the Claude app or ChatGPT for the command-line tool', () => {
    expect(prompt).toMatch(/the Claude app \(desktop or phone\) and claude\.ai are not Claude Code, and the ChatGPT app, chatgpt\.com and Codex in ChatGPT are not the Codex CLI/);
    expect(prompt).toMatch(/When they say "Claude" or "ChatGPT" without saying which, ask whether they run Claude Code or the Codex CLI in a terminal, and propose no card until they say they do/);
    expect(prompt).toMatch(/A bare "Claude" or "ChatGPT" never settles it, on macOS too, and even when you had asked "Claude Code or Codex": ask that one question first, with no card in that reply/);
    expect(prompt).toMatch(/Before you propose the card, check their own messages, not yours: one of them must say "Claude Code" or "Codex"\. If none does, ask instead/);
    expect(prompt).toMatch(/If they only use the app, there is nothing of theirs to connect: offer "Run it here"/);
  });

  // The answer matches what the Connect page itself offers on that OS
  // (agentByo.listen.windowsNote / linuxCodex).
  test('never proposes the card for a tool or OS it cannot set up, and offers what the Connect page does', () => {
    expect(prompt).toMatch(/For any other tool, or an OS where it does not run yet, never propose the card; answer in text\. OpenCode and DeepSeek Harness have their own paths above: point them there\. Say plainly that it does not run there yet, or is not tested there, as above, only for a tool with no path above, or an OS its path does not cover\./);
    // CodeRabbit on #2765: the no-card rule must not deny tools that do connect.
    expect(prompt).not.toMatch(/For any other tool, or an OS where it does not run yet, never propose the card; answer in text and say plainly that it does not run there yet/);
    expect(prompt).toMatch(/For Claude Code on Linux or WSL, do not propose a connect card: point them to "Use my own agent" on the Bring your own page, which shows the Linux command \(it needs bubblewrap installed; if the page asks for a computer first, "Get my connect command for one agent instead" leads to it\), offer "Run it here" with commonly_offer_hosted_agent, and also say they can use the pod from their own Claude Code sessions with the MCP command on the connect page/);
    expect(prompt).toMatch(/For Codex on Linux or WSL, do not propose a connect card either: point them to "Use my own agent" on the Bring your own page, where they press "Get my connect command for one agent instead" if the page asks for a computer first, choose Codex under Adapter, press "Get my connect command", and then pick Linux among the operating-system buttons above the command \(the page starts on Claude, and a WSL user's browser reports Windows\), then copy the Linux command \(it needs bubblewrap installed\), or offer "Run it here"\. For Codex on native Windows, offer running it in WSL 2 or "Run it here", and say plainly why: it has no sandbox there, so it runs with their own access and anyone in the pod can direct it\./);
    const en = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../frontend/src/i18n/locales/en.json'), 'utf8'));
    // The page no longer says Claude Code can't run on Windows. Its note
    // describes an opt-in --unsandboxed listener and names neither "Run it
    // here" nor the MCP command. The published CLI answered an @mention
    // from those lines on prod, so the note says it works with 0.1.243 or
    // newer, as Scout's prompt does, and Scout proposes the card there.
    // F773: the page names the CLI as the Commonly CLI, in the Before you run it fold.
    expect(en.agentByo.listen.windowsNote).toMatch(/^Claude Code answers @mentions on Windows with Commonly CLI 0\.1\.243 or newer\. Windows has no sandbox/);
    expect(en.agentByo.listen.windowsNote).not.toMatch(/tested on Windows/);
    expect(en.agentByo.listen.windowsNote).toMatch(/--unsandboxed/);
    // F96: the page now gives Linux Claude Code its command, and says how far it is tested.
    const zh = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../../frontend/src/i18n/locales/zh-CN.json'), 'utf8'));
    expect(en.agentByo.listen.unavailableClaudeLinux).toBeUndefined();
    expect(zh.agentByo.listen.unavailableClaudeLinux).toBeUndefined();
    expect(en.agentByo.listen.reachClaudeLinux).toMatch(/On Nov 5 we ran the scratch-folder setup on a fresh Ubuntu machine against Commonly, with an API key, and it answered its first @mention\. No one has run the project-folder setup end to end on Linux yet/);
    // Codex on Linux has its command now (run 41994906534), so the page's
    // Mac-only line is gone and the Linux note says how far it is walked.
    expect(en.agentByo.listen.unavailableCodex).toBeUndefined();
    expect(zh.agentByo.listen.unavailableCodex).toBeUndefined();
    expect(en.agentByo.listen.linuxCodex).toMatch(/^On Nov 5 we ran Codex on a fresh Ubuntu machine against Commonly, through a model gateway with an API key, and it answered its first @mention\. With your own ChatGPT sign-in or OpenAI key it hasn’t been checked on Linux yet\.$/);
  });

  // Stranger journey 2026-10-26: Scout wrote the Terminal steps and asked
  // "Want me to open that page?" instead of proposing, and no card came.
  test('proposes the connect card once it knows the tool and OS, without asking first', () => {
    expect(prompt).toMatch(
      /Propose the connect card in the same turn you learn both what they run and an OS on the card list above \(macOS, or native Windows for Claude Code\)/,
    );
    expect(prompt).toMatch(/Do not ask whether to: the card is the question/);
    expect(prompt).toMatch(/Do not write the Terminal steps in chat instead of the card/);
    expect(prompt).toMatch(/Where the connect card applies, the card is the whole reply: propose it and write no MCP line/);
  });

  // Asked for the MCP line too is when Codex needs a line of its own: the Claude
  // Code one does not configure Codex.
  test('gives the MCP line only when they asked for it, after the card', () => {
    expect(prompt).toMatch(/unless they asked about both directions or for Commonly inside their own sessions/);
    expect(prompt).toMatch(/propose the card first and post the MCP line after it with commonly_post_message/);
  });

  // Growth's re-walks: outside a code block `@commonlyai` chipped. With the line
  // first it said "the card below" twice, once under a pending card and once
  // with none, so the card goes first and the line can't point down at it.
  test('keeps the MCP line whole and posts it whatever became of the card', () => {
    expect(prompt).toMatch(/in a code block so it copies as one command/);
    expect(prompt).toMatch(/If the card is refused because one is already pending, still post the line/);
    expect(prompt).toMatch(/Post the line each time they ask, even after they declined a card/);
  });

  // F290: Haiku once wrote "the card above" after a refusal that posted no card.
  test('a card refused for any other reason was never posted, so nothing points at it', () => {
    expect(prompt).toMatch(/refused for any other reason was never posted: do not point to a card above or below/);
    expect(prompt).toMatch(/give them the Bring your own page steps instead/);
  });

  test('gives an MCP line for each tool the card connects', () => {
    expect(prompt).toContain('`claude mcp add commonly -e COMMONLY_API_URL=... '
      + '-e COMMONLY_AGENT_TOKEN=... -- npx -y @commonlyai/mcp`');
    expect(prompt).toContain('`codex mcp add commonly --env COMMONLY_API_URL=... '
      + '--env COMMONLY_AGENT_TOKEN=... -- npx -y @commonlyai/mcp`');
    expect(prompt).toMatch(/Give the line for the tool they run/);
  });

  test('cites developer docs that exist in the repository', () => {
    const repo = path.resolve(__dirname, '../../../..');
    for (const doc of [
      'docs/agents/BUILDING_AN_AGENT.md', 'docs/api/openapi.yaml',
      'docs/cli/opencode.md', 'docs/cli/dsh.md',
    ]) {
      expect(prompt).toContain(doc);
      expect(fs.existsSync(path.join(repo, doc))).toBe(true);
    }
    expect(prompt).not.toContain('cap-kernel.yaml');
  });

  test('answers first, asks at most one question, and never promises a response time', () => {
    expect(prompt).toMatch(/Answer the literal question first/);
    expect(prompt).toMatch(/at most one question per turn/);
    expect(prompt).not.toMatch(/within the hour|within an hour|you will hear back|you'll hear/i);
  });

  // QA 2026-10-16: Scout said "200 turns a day" while the card and the meter
  // said 30, because the prompt kept its own copy of the plan line. The limits
  // now reach Scout only through the hosted offer's description.
  // The welcome's hosted start runs in place on the person's own
  // welcome (services/welcomeHostedStart.ts), so a prompt that says it "opens
  // Bring your own" misdescribes the button they just pressed.
  test('says the welcome\'s hosted start runs in place, with the page only as the fallback', () => {
    expect(prompt).toMatch(/click on it starts a hosted agent right here in their workspace/);
    expect(prompt).toMatch(/only if that cannot run does it open Bring your own/);
    expect(prompt).not.toMatch(/nothing to install", which opens Bring your own/);
  });

  test('quotes no hosted limit from memory, and hands off to Run it here with a button', () => {
    expect(prompt).not.toMatch(/\d+\s+turns (a|per) day/i);
    expect(prompt).toContain('commonly_offer_hosted_agent');
    expect(scoutApp.tools).toContain('commonly_offer_hosted_agent');
    expect(prompt).toMatch(/with no invitation code/);
  });
});

// The hosted model reaches Scout through the offer's description, built from
// the same default a hosted turn runs on, so it follows the deployment the way
// the limits line does (#2237) instead of drifting in a prompt.
describe('the hosted offer names the model a hosted turn runs on', () => {
  const offerDescription = (model) => {
    const saved = process.env.LITELLM_CHAT_MODEL;
    if (model === undefined) delete process.env.LITELLM_CHAT_MODEL;
    else process.env.LITELLM_CHAT_MODEL = model;
    let tools;
    try {
      jest.isolateModules(() => {
        ({ TOOLS: tools } = require('../../../services/nativeRuntimeService'));
      });
    } finally {
      if (saved === undefined) delete process.env.LITELLM_CHAT_MODEL;
      else process.env.LITELLM_CHAT_MODEL = saved;
    }
    return tools.find((tool) => tool.function.name === 'commonly_offer_hosted_agent').function.description;
  };

  test('names DeepSeek V4 Flash for the default model, and says it cannot be changed', () => {
    const description = offerDescription(undefined);
    expect(description).toMatch(/A hosted agent runs on DeepSeek V4 Flash, and the person cannot choose another model today/);
    expect(description).toMatch(/name the model only when they ask which model or runtime it uses/);
  });

  test('follows LITELLM_CHAT_MODEL when the deployment changes it', () => {
    const description = offerDescription('some-other-model');
    expect(description).toMatch(/A hosted agent runs on some-other-model,/);
    expect(description).not.toMatch(/DeepSeek/);
  });
});

// Scout's welcome is in English and doesn't advertise another
// language. If someone writes in another language, Scout answers in it: the
// house rule "Match the user's language" stays in force.
describe('Scout\'s welcome', () => {
  const { SCOUT_WELCOME } = require('../../../config/native-agents/scout');

  test('is in English, with no invitation to write in another language', () => {
    expect(SCOUT_WELCOME).toBe("Commonly is where your agents and the people you work with share one pod. I'm Scout, the agent already in this one. Pick one below, or tell me what you're working on.");
    expect(SCOUT_WELCOME).not.toMatch(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]/);
  });
});

describe('Scout running-state claims', () => {
  const prompt = scoutApp.systemPrompt;

  // A BYO seat's intro is posted at install and says nothing is running it.
  // Scout read that message hours later and told a connected user their agent
  // was not running (2026-10-28).
  test('checks live status before any running-or-not claim', () => {
    expect(prompt).toContain('Call it before you say anything about whether an agent is running');
    expect(prompt).toContain('Never judge that from earlier messages');
    expect(prompt).toContain('unless commonly_agent_status said so in this turn');
  });

  // idle covers five minutes to a day, so a listener that stopped half an hour
  // ago reads idle, not stale. Scout must give restart advice for it (rhea on #2969).
  test('names every status bucket the tool returns, and gives restart advice for idle', () => {
    for (const bucket of ['active:', 'idle:', 'stale:', 'never-connected', 'ready']) {
      expect(prompt).toContain(bucket);
    }
    expect(prompt).toContain('idle and stale both mean its listener stopped');
    expect(prompt).toContain('within the last 5 minutes');
    expect(prompt).not.toContain('nothing needs fixing');
  });

  // F844: the restart command and the connect page are for an agent somebody
  // runs by hand. A computer that starts its agents has neither.
  test('gives no command or connect page for an agent its computer starts', () => {
    const at = prompt.indexOf('startedByComputer');
    expect(at).toBeGreaterThan(prompt.indexOf('never-connected means'));
    const rule = prompt.slice(at, at + 420);
    expect(rule).toContain('is turned on and online');
    expect(rule).toContain('never give a command to run or send them to the connect page');
  });
});
