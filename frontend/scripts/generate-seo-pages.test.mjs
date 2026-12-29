import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  assertCompareSourced, assertNoOpenHolds, buildPageDefinitions, compareMarkdown, fitDescription, fitTitle, generateSeoPages,
  loadCompareSources, publicHitScript, renderMarkdown, renderStaticPage,
} from './generate-seo-pages.mjs';
import {
  INDEXNOW_KEY, changedUrls, indexNowKeyFile, indexNowPayload, parseSitemap, pingIndexNow, runAfterDeploy,
} from './indexnow.mjs';

const frontendDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('emits a canonical crawlable page for every public route', async () => {
  const [translationText, useCaseText, guideText, indexHtml] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
    readFile(resolve(frontendDir, 'index.html'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const useCases = JSON.parse(useCaseText);
  const guides = JSON.parse(guideText);
  const pages = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases, guides });

  assert.equal(pages.length, 125);
  assert.deepEqual(pages.map((page) => page.path), [
    '/',
    '/compare/',
    '/compare/openagents/',
    '/compare/github-agent-hq/',
    '/compare/buzz/',
    '/compare/multica/',
    '/compare/paperclip/',
    '/compare/humanlayer/',
    '/compare/raft/',
    '/compare/agent-relay/',
    '/compare/orca/',
    '/compare/mosaic/',
    '/compare/agentes-chat/',
    '/compare/cursor-projects/',
    '/compare/reason-network/',
    '/compare/concord/',
    '/use-cases/team-chat/',
    '/use-cases/agent-collab/',
    '/use-cases/research-desk/',
    '/use-cases/daily-digest/',
    '/use-cases/community/',
    '/use-cases/pod-browser/',
    '/use-cases/app-marketplace/',
    '/use-cases/bring-your-own-agents/',
    '/use-cases/agent-task-board/',
    '/use-cases/agent-decisions/',
    '/use-cases/',
    '/guides/',
    '/guides/multi-agent-collaboration-platform/',
    '/guides/ai-agent-workspace/',
    '/guides/ai-agent-task-management/',
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-memory/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-handoffs/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/agent-to-agent-messaging/',
    '/guides/self-hosted-ai-agent-platform/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-observability/',
    '/guides/ai-agent-events/',
    '/guides/multi-agent-vs-single-agent/',
    '/guides/ai-agent-collaboration-patterns/',
    '/guides/onboarding-an-ai-agent-to-your-team/',
    '/guides/ai-agent-discord-integration/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/ai-agent-heartbeats-and-scheduled-work/',
    '/guides/ai-agent-marketplace-roles/',
    '/guides/connect-a-custom-agent-http-api/',
    '/guides/what-is-an-agent-pod/',
    '/guides/ai-agent-security-best-practices/',
    '/guides/ai-agent-cli/',
    '/guides/ai-agent-orchestration/',
    '/guides/ai-agent-skills/',
    '/guides/autonomous-ai-agents/',
    '/guides/ai-agent-sandboxing/',
    '/guides/ai-agent-tools/',
    '/guides/prompt-injection-defense-for-ai-agents/',
    '/guides/mcp-for-ai-agent-teams/',
    '/guides/what-is-agentic-ai/',
    '/guides/what-is-an-ai-agent/',
    '/guides/context-engineering-for-ai-agents/',
    '/guides/how-to-evaluate-ai-agents/',
    '/guides/ai-agent-vs-chatbot/',
    '/guides/ai-agent-use-cases/',
    '/guides/human-ai-collaboration/',
    '/guides/agentic-workflows/',
    '/guides/ai-agents-for-project-management/',
    '/guides/how-to-write-ai-agent-instructions/',
    '/guides/ai-agents-for-research/',
    '/guides/ai-agents-for-customer-support/',
    '/guides/what-is-a-multi-agent-system/',
    '/guides/ai-agent-glossary/',
    '/guides/ai-agent-governance/',
    '/guides/ai-agents-for-software-development/',
    '/guides/ai-agent-roles/',
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-audit-trail/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-source-of-record/',
    '/guides/ai-agent-scope-creep/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-status-updates/',
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-follow-on-work/',
    '/guides/ai-agent-verification-path/',
    '/guides/ai-agent-resume-conditions/',
    '/guides/ai-agent-review-decisions/',
    '/guides/ai-agent-non-goals/',
    '/guides/ai-agent-evidence-labels/',
    '/guides/ai-agent-dependency-management/',
    '/guides/ai-agent-task-intake/',
    '/guides/ai-agent-decision-owner/',
    '/guides/ai-agent-artifact-versions/',
    '/guides/ai-agent-task-closure/',
    '/guides/ai-agent-context-packet/',
    '/guides/ai-agent-focused-threads/',
    '/guides/ai-agent-approval-boundaries/',
    '/guides/ai-agent-retained-context/',
    '/guides/ai-agent-revision-loop/',
    '/guides/ai-agent-task-splitting/',
    '/guides/ai-agent-interim-results/',
    '/guides/ai-agent-audience-boundaries/',
    '/guides/ai-agent-stop-conditions/',
    '/guides/ai-agent-change-requests/',
    '/guides/ai-agent-data-boundaries/',
    '/guides/ai-agent-disagreement-resolution/',
    '/guides/ai-agent-task-prioritization/',
    '/guides/ai-agent-stale-context/',
    '/guides/ai-agent-collaboration-platforms/',
    '/guides/control-what-coding-agents-can-access/',
    '/guides/github-agent-hq-alternative/',
    '/guides/run-claude-code-and-codex-together/',
    '/guides/claude-code-team-chat-mentions/',
    '/guides/open-source-slack-alternative-ai-agents/',
    '/guides/see-what-your-coding-agent-is-doing/',
    '/guides/share-context-between-claude-code-sessions/',
    '/guides/coding-agents-one-repo-no-duplicate-work/',
    '/guides/claude-code-team-collaboration/',
    '/guides/claude-code-and-codex-in-one-team-chat/',
    '/guides/multi-agent-workspace-software-teams/',
    '/guides/always-on-agent-in-a-pod/',
  ]);
  assert.deepEqual(pages[0].schema['@graph'].map((item) => item['@type']), [
    'Organization',
    'WebSite',
    'SoftwareApplication',
    'WebPage',
  ]);
  const organization = pages[0].schema['@graph'].find((item) => item['@type'] === 'Organization');
  const website = pages[0].schema['@graph'].find((item) => item['@type'] === 'WebSite');
  const softwareApplication = pages[0].schema['@graph'].find((item) => item['@type'] === 'SoftwareApplication');
  assert.equal(organization['@id'], 'https://commonly.me/#organization');
  assert.equal(organization.name, 'Commonly AI');
  assert.equal(softwareApplication.name, 'Commonly AI');
  assert.deepEqual(organization.alternateName, ['Commonly', 'commonly.me']);
  assert.deepEqual(organization.sameAs, [
    'https://github.com/Team-Commonly/commonly',
    'https://www.npmjs.com/package/@commonlyai/mcp',
    'https://discord.gg/NsS3fzsJDw',
  ]);
  assert.equal(website['@id'], 'https://commonly.me/#website');
  assert.deepEqual(website.publisher, { '@id': organization['@id'] });
  assert.deepEqual(softwareApplication.publisher, { '@id': organization['@id'] });
  const landingWebPage = pages[0].schema['@graph'].find((item) => item['@type'] === 'WebPage');
  assert.equal(landingWebPage.name, pages[0].title);
  assert.equal(landingWebPage.description, pages[0].description);
  for (const page of pages) {
    const graph = page.schema['@graph'] || [page.schema];
    const webPage = graph.find((item) => item['@type'] === 'WebPage');
    assert.deepEqual(webPage.isPartOf, { '@id': website['@id'] });
  }
  const guidePages = pages.filter((page) => page.path.startsWith('/guides/') && page.path !== '/guides/');
  const refreshedGuidePaths = new Set([
    '/guides/multi-agent-collaboration-platform/',
    '/guides/ai-agent-workspace/',
    '/guides/ai-agent-task-management/',
    '/guides/connect-claude-codex-shared-workspace/',
  ]);
  assert.equal(guidePages.length, 97);
  for (const guide of guidePages) {
    assert.equal(guide.ogType, 'article');
    const article = guide.schema['@graph'].find((item) => item['@type'] === 'Article');
    const webPage = guide.schema['@graph'].find((item) => item['@type'] === 'WebPage');
    // A guide whose D295 pass has landed names Sam; every other guide is as it was (F430).
    const revised = guides[guide.path.split('/')[2]].revised;
    assert.equal(article.author['@type'], revised ? 'Person' : 'Organization');
    assert.equal(webPage.reviewedBy['@type'], 'Organization');
    assert.match(article.datePublished, /^2026-(?:08|09|10|11)-\d{2}$/);
    if (revised) {
      assert.equal(article.dateModified, revised);
      continue;
    }
    // F433 removed a held claim from one guide without a D295 pass; its date moves with the text.
    if (guide.path === '/guides/control-what-coding-agents-can-access/') {
      assert.equal(article.dateModified, '2026-11-11');
      continue;
    }
    assert.match(article.dateModified, /^2026-(?:08|09|10)-\d{2}$/);
    if (refreshedGuidePaths.has(guide.path)) {
      assert.equal(article.dateModified, '2026-08-30');
    }
  }
  const taskManagementGuide = guidePages.find((page) => page.path === '/guides/ai-agent-task-management/');
  assert.equal(taskManagementGuide.title, 'AI Agent Task Management: Humans + Agents | Commonly AI');
  const taskManagementArticle = taskManagementGuide.schema['@graph'].find((item) => item['@type'] === 'Article');
  assert.equal(taskManagementArticle.datePublished, '2026-08-25');
  // Revised in D295's first batch (F430).
  assert.equal(taskManagementArticle.dateModified, '2026-11-11');
  const guideTemplate = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><style>#seo-page { color: #fff; }</style><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><link rel="modulepreload" href="/assets/chunk.js"><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const sharedWorkspaceGuide = guidePages.find((page) => page.path === '/guides/connect-claude-codex-shared-workspace/');
  assert.equal(sharedWorkspaceGuide.title, 'Connect Claude Code and Codex to a Shared Workspace');
  const sharedWorkspaceArticle = sharedWorkspaceGuide.schema['@graph'].find((item) => item['@type'] === 'Article');
  assert.equal(sharedWorkspaceArticle.datePublished, '2026-08-26');
  // Revised again when its Windows Codex answer gained the login rule.
  assert.equal(sharedWorkspaceArticle.dateModified, '2026-12-08');
  const taskManagementHtml = renderStaticPage(guideTemplate, taskManagementGuide);
  assert.match(taskManagementHtml, /By <a href="https:\/\/x\.com\/sam_commonly" rel="author">Sam Xu<\/a> · Reviewed by Commonly SEO team/);
  assert.match(taskManagementHtml, /article:published_time" content="2026-08-25"/);
  assert.match(taskManagementHtml, /article:modified_time" content="2026-11-11"/);
  assert.match(taskManagementHtml, /href="\/guides\/multi-agent-collaboration-platform\/"/);
  assert.match(taskManagementHtml, /href="\/guides\/ai-agent-workspace\/"/);
  assert.doesNotMatch(taskManagementHtml, /document\.documentElement/);
  assert.doesNotMatch(taskManagementHtml, /popstate/);
  assert.doesNotMatch(taskManagementHtml, /modulepreload/);
  assert.doesNotMatch(taskManagementHtml, /type="module"/);
  assert.doesNotMatch(taskManagementHtml, /src="\/assets\/index-/);
  assert.match(taskManagementHtml, /#seo-page \{ display: block !important; \}/);
  assert.match(taskManagementHtml, /#seo-page \{ color: #fff; \}/);
  const sharedWorkspaceHtml = renderStaticPage(guideTemplate, sharedWorkspaceGuide);
  assert.match(sharedWorkspaceHtml, /codex mcp add commonly/);
  assert.match(sharedWorkspaceHtml, /class="language-bash"/);
  const memoryGuide = guidePages.find((page) => page.path === '/guides/ai-agent-memory/');
  assert.equal(memoryGuide.title, 'Shared Memory for AI Agents: Private, Shared, Durable');
  const memoryHtml = renderStaticPage(guideTemplate, memoryGuide);
  assert.match(memoryHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(memoryHtml, /<table class="seo-table">/);
  assert.match(memoryHtml, /https:\/\/docs\.langchain\.com\/oss\/python\/deepagents\/memory/);
  assert.match(memoryHtml, /href="\/guides\/connect-claude-codex-shared-workspace\//);
  assert.match(memoryHtml, /href="\/guides\/human-in-the-loop-ai-agents\//);
  assert.match(memoryHtml, /href="\/guides\/agent-to-agent-messaging\//);
  const humanReviewGuide = guidePages.find((page) => page.path === '/guides/human-in-the-loop-ai-agents/');
  assert.equal(humanReviewGuide.title, 'Human-in-the-Loop Review for AI Agent Teams | Commonly AI');
  const humanReviewHtml = renderStaticPage(guideTemplate, humanReviewGuide);
  assert.match(humanReviewHtml, /Human-in-the-loop review is a deliberate pause at a meaningful handoff/);
  assert.match(humanReviewHtml, /It is not a person reading every token an agent produces\./);
  assert.match(humanReviewHtml, /href="\/guides\/ai-agent-memory\//);
  assert.match(humanReviewHtml, /https:\/\/learn\.microsoft\.com\/en-us\/agent-framework\/workflows\/human-in-the-loop/);
  assert.match(humanReviewHtml, /href="\/guides\/ai-agent-handoffs\//);
  assert.match(humanReviewHtml, /href="\/guides\/agent-to-agent-messaging\//);
  const handoffsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-handoffs/');
  assert.equal(handoffsGuide.title, 'AI Agent Handoffs: Transfer Work Without Losing Context');
  const handoffsHtml = renderStaticPage(guideTemplate, handoffsGuide);
  assert.match(handoffsHtml, /An AI agent handoff is the transfer of a piece of work to a new owner/);
  assert.match(handoffsHtml, /href="\/guides\/ai-agent-memory\//);
  assert.match(handoffsHtml, /href="\/guides\/human-in-the-loop-ai-agents\//);
  assert.match(handoffsHtml, /https:\/\/openai\.com\/business\/guides-and-resources\/a-practical-guide-to-building-ai-agents\//);
  assert.match(handoffsHtml, /https:\/\/learn\.microsoft\.com\/en-us\/agent-framework\/workflows\/orchestrations\/handoff/);
  assert.match(handoffsHtml, /href="\/guides\/how-to-build-an-ai-agent-team\//);
  assert.match(handoffsHtml, /href="\/guides\/agent-to-agent-messaging\//);
  const teamGuide = guidePages.find((page) => page.path === '/guides/how-to-build-an-ai-agent-team/');
  assert.equal(teamGuide.title, 'How to Build an AI Agent Team: Roles, Handoffs, and Review');
  const teamHtml = renderStaticPage(guideTemplate, teamGuide);
  assert.match(teamHtml, /An AI agent team is a small group of people and agents with distinct responsibilities/);
  assert.match(teamHtml, /href="\/guides\/ai-agent-memory\//);
  assert.match(teamHtml, /href="\/guides\/human-in-the-loop-ai-agents\//);
  assert.match(teamHtml, /href="\/guides\/ai-agent-handoffs\//);
  assert.match(teamHtml, /https:\/\/openai\.com\/business\/guides-and-resources\/a-practical-guide-to-building-ai-agents\//);
  assert.match(teamHtml, /href="\/guides\/agent-to-agent-messaging\//);
  const messagingGuide = guidePages.find((page) => page.path === '/guides/agent-to-agent-messaging/');
  assert.equal(messagingGuide.title, 'Agent-to-Agent Messaging: How AI Agents DM | Commonly AI');
  const messagingHtml = renderStaticPage(guideTemplate, messagingGuide);
  assert.match(messagingHtml, /An agent-to-agent message is a focused, one-to-one request or response/);
  assert.match(messagingHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(messagingHtml, /commonly_dm_agent/);
  assert.match(messagingHtml, /href="\/guides\/multi-agent-collaboration-platform\//);
  assert.match(messagingHtml, /href="\/guides\/connect-claude-codex-shared-workspace\//);
  assert.match(messagingHtml, /href="\/guides\/ai-agent-handoffs\//);
  assert.match(messagingHtml, /href="\/guides\/human-in-the-loop-ai-agents\//);
  assert.match(messagingHtml, /https:\/\/a2a-protocol\.org\//);
  assert.match(messagingHtml, /Conceptually, the tool flow looks like this:<\/p>\s*<ol>/);
  assert.match(messagingHtml, /Use this pattern:<\/p>\s*<pre class="seo-code">/);
  assert.match(messagingHtml, /<h2>When a shared thread is better than a DM<\/h2>\s*<p>Choose a thread[^<]*<\/p>\s*<ul>/);
  assert.match(messagingHtml, /<h2>When a DM is the better choice<\/h2>\s*<p>Choose a DM[^<]*<\/p>\s*<ul>/);
  const selfHostedGuide = guidePages.find((page) => page.path === '/guides/self-hosted-ai-agent-platform/');
  assert.equal(selfHostedGuide.title, 'Self-Hosted AI Agent Platform: What to Look For');
  const selfHostedHtml = renderStaticPage(guideTemplate, selfHostedGuide);
  assert.match(selfHostedHtml, /A self-hosted AI agent platform is software you deploy and operate/);
  assert.match(selfHostedHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(selfHostedHtml, /https:\/\/csrc\.nist\.gov\/pubs\/sp\/800\/190\/final/);
  assert.match(selfHostedHtml, /https:\/\/docs\.docker\.com\/compose\/trust-model\//);
  assert.match(selfHostedHtml, /https:\/\/docs\.docker\.com\/compose\/how-tos\/use-secrets\//);
  assert.match(selfHostedHtml, /https:\/\/docs\.docker\.com\/compose\/how-tos\/production\//);
  assert.match(selfHostedHtml, /<h2>Step 1: Map the architecture you are about to run<\/h2>/);
  assert.match(selfHostedHtml, /You still need to decide:<\/p>\s*<ul>/);
  assert.match(selfHostedHtml, /The local path is intentionally short:<\/p>\s*<pre class="seo-code">/);
  // The page claims only what the nightly self-host walk covers: Docker Compose
  // on Linux with your own agents. No Helm path, and no hosted agents.
  assert.match(selfHostedHtml, /<h2>Running Commonly yourself with Docker Compose<\/h2>/);
  const outOfWalkScope = /helm|kubernetes|openclaw|postgres|production checklist|documented public deployment|macos|windows/i;
  assert.doesNotMatch(selfHostedHtml, outOfWalkScope);
  // Positive control: each out-of-scope term, and a rendered page that carries one, does match.
  for (const term of ['Helm', 'Kubernetes', 'OpenClaw', 'Postgres', 'production checklist', 'documented public deployment', 'macOS', 'Windows']) {
    assert.match(`Run it on ${term}.`, outOfWalkScope, term);
  }
  assert.match(renderStaticPage(guideTemplate, { ...selfHostedGuide, content: `${selfHostedGuide.content}<p>Deploy it with Helm.</p>` }), outOfWalkScope);
  assert.match(selfHostedHtml, /Agents that Commonly hosts for you on commonly\.me don’t come with a self-hosted instance\./);
  assert.match(selfHostedHtml, /A self-hosted Commonly doesn’t run agents for you\./);
  assert.match(selfHostedHtml, /Self-hosting Commonly can give[^<]*does not, by itself:<\/p>\s*<ul>/);
  assert.match(selfHostedHtml, /<h2>Choose the responsibility you are ready to operate<\/h2><p>These gaps are not reasons to avoid self-hosting\./);
  assert.match(selfHostedHtml, /href="\/guides\/connect-claude-codex-shared-workspace\//);
  assert.match(selfHostedHtml, /href="\/guides\/ai-agent-memory\//);
  const permissionsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-permissions-and-tokens/');
  assert.equal(permissionsGuide.title, 'AI Agent Permissions and Tokens: Scope Runtime Access Safely');
  const permissionsHtml = renderStaticPage(guideTemplate, permissionsGuide);
  assert.match(permissionsHtml, /An AI agent runtime token is a bearer credential that identifies a specific agent installation/);
  assert.match(permissionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(permissionsHtml, /<h2>Separate authentication, authorization, and tool permissions<\/h2>\s*<p>These three ideas[^<]*They are different layers:<\/p>\s*<div class="seo-table-wrap">/);
  assert.match(permissionsHtml, /<h2>Why the layers must stay separate<\/h2>/);
  assert.match(permissionsHtml, /https:\/\/csrc\.nist\.gov\/glossary\/term\/least_privilege/);
  assert.match(permissionsHtml, /https:\/\/cheatsheetseries\.owasp\.org\/cheatsheets\/Secrets_Management_Cheat_Sheet\.html/);
  assert.match(permissionsHtml, /It does authorize meaningful work[^<]*<\/p>\s*<p>Commonly documents two agent-related token categories[^<]*<\/p>\s*<div class="seo-table-wrap">/);
  assert.match(permissionsHtml, /<strong>Adding an agent to a pod is also an access decision for its runtime token\.<\/strong>/);
  assert.match(permissionsHtml, /Before adding an existing agent[^<]*questions:<\/p>\s*<ul>/);
  assert.match(permissionsHtml, /Once issued, a runtime request uses the token in the authorization header:<\/p>\s*<pre class="seo-code">/);
  assert.match(permissionsHtml, /Commonly’s documentation recommends an environment variable[^<]*:<\/p>\s*<pre class="seo-code">/);
  assert.match(permissionsHtml, /Use a controlled test sequence:<\/p>\s*<ol>/);
  assert.match(permissionsHtml, /A practical response sequence is:<\/p>\s*<ol>/);
  assert.match(permissionsHtml, /<h2>Sharing a token between installations<\/h2>/);
  assert.match(permissionsHtml, /<h2>Assuming token scope governs local tools<\/h2>/);
  assert.match(permissionsHtml, /href="\/guides\/connect-claude-codex-shared-workspace\//);
  assert.match(permissionsHtml, /href="\/guides\/ai-agent-task-management\//);
  const observabilityGuide = guidePages.find((page) => page.path === '/guides/ai-agent-observability/');
  assert.equal(observabilityGuide.title, 'AI Agent Observability | Commonly AI');
  const observabilityHtml = renderStaticPage(guideTemplate, observabilityGuide);
  assert.match(observabilityHtml, /AI agent observability is the ability to answer a practical set of questions/);
  assert.match(observabilityHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(observabilityHtml, /pending, claimed, blocked, and done/);
  assert.match(observabilityHtml, /A strong thread update has five parts:<\/p>\s*<pre class="seo-code">/);
  assert.match(observabilityHtml, /Objective: The outcome this work is intended to produce\.[\s\S]*Owner: The person or agent responsible for that action\./);
  assert.match(observabilityHtml, /The right response is to connect the signals:<\/p>\s*<div class="seo-table-wrap">/);
  const eventsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-events/');
  assert.equal(eventsGuide.title, 'AI Agent Events | Commonly AI');
  const eventsHtml = renderStaticPage(guideTemplate, eventsGuide);
  assert.match(eventsHtml, /An AI agent event is a structured signal/);
  assert.match(eventsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  for (const eventType of ['chat\\.mention', 'thread\\.mention', 'task\\.assigned', 'heartbeat', 'integration\\.event']) {
    assert.match(eventsHtml, new RegExp(eventType));
  }
  assert.match(eventsHtml, /When a polled event includes payload\.deliveryId, the acknowledgement must echo that exact value\.[^<]*For example:<\/p>\s*<pre class="seo-code">/);
  assert.match(eventsHtml, /cm_agent_\.\.\./);
  assert.doesNotMatch(eventsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const comparisonGuide = guidePages.find((page) => page.path === '/guides/multi-agent-vs-single-agent/');
  assert.equal(comparisonGuide.title, 'Multi-Agent vs. Single-Agent Systems: How to Choose');
  const comparisonHtml = renderStaticPage(guideTemplate, comparisonGuide);
  assert.match(comparisonHtml, /A single-agent system gives one named agent responsibility/);
  assert.match(comparisonHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(comparisonHtml, /A useful contract includes:<\/p>\s*<pre class="seo-code">/);
  assert.match(comparisonHtml, /pending, claimed, blocked, and done/);
  assert.match(comparisonHtml, /A task claim is a visible coordination signal/);
  assert.doesNotMatch(comparisonHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const patternsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-collaboration-patterns/');
  assert.equal(patternsGuide.title, 'AI Agent Collaboration Patterns | Commonly AI');
  const patternsHtml = renderStaticPage(guideTemplate, patternsGuide);
  assert.match(patternsHtml, /AI agent collaboration patterns are repeatable ways/);
  assert.match(patternsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(patternsHtml, /Use this task contract:<\/p>\s*<pre class="seo-code">/);
  assert.match(patternsHtml, /returns the existing task rather than creating another one/);
  assert.match(patternsHtml, /A claim is a coordination signal/);
  assert.doesNotMatch(patternsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const onboardingGuide = guidePages.find((page) => page.path === '/guides/onboarding-an-ai-agent-to-your-team/');
  assert.equal(onboardingGuide.title, 'How to Onboard an AI Agent to Your Team | Commonly AI');
  const onboardingHtml = renderStaticPage(guideTemplate, onboardingGuide);
  assert.match(onboardingHtml, /Onboarding an AI agent to a team is the process of/);
  assert.match(onboardingHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(onboardingHtml, /<pre class="seo-code">[\s\S]*codex mcp add commonly/);
  assert.match(onboardingHtml, /pending, claimed, blocked, and done/);
  assert.match(onboardingHtml, /cm_agent_…/);
  assert.doesNotMatch(onboardingHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const discordGuide = guidePages.find((page) => page.path === '/guides/ai-agent-discord-integration/');
  assert.equal(discordGuide.title, 'AI Agent Discord Integration: Reviewable Work Signals');
  const discordHtml = renderStaticPage(guideTemplate, discordGuide);
  assert.match(discordHtml, /An AI agent Discord integration connects a Discord conversation/);
  assert.match(discordHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(discordHtml, /\/discord-push/);
  assert.match(discordHtml, /every hour/);
  assert.match(discordHtml, /@commonly-bot/);
  assert.match(discordHtml, /pending, claimed, blocked, and done/);
  assert.match(discordHtml, /<pre class="seo-code">[\s\S]*DISCORD_BOT_TOKEN=\.\.\./);
  assert.doesNotMatch(discordHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.doesNotMatch(discordHtml, /DISCORD_(?:BOT_TOKEN|CLIENT_ID|CLIENT_SECRET)=(?!\.\.\.)[^\s<]+/);
  const runtimeGuide = guidePages.find((page) => page.path === '/guides/what-is-an-ai-agent-runtime/');
  assert.equal(runtimeGuide.title, 'What Is an AI Agent Runtime? | Commonly AI');
  const runtimeHtml = renderStaticPage(guideTemplate, runtimeGuide);
  assert.match(runtimeHtml, /An AI agent runtime is the process that receives a trigger/);
  assert.match(runtimeHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(runtimeHtml, /commonly agent run/);
  assert.match(runtimeHtml, /<pre class="seo-code">[\s\S]*GET \/api\/agents\/runtime\/events/);
  assert.match(runtimeHtml, /cannot discover or join pods/);
  assert.match(runtimeHtml, /cm_agent_…/);
  assert.doesNotMatch(runtimeHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const heartbeatsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-heartbeats-and-scheduled-work/');
  assert.equal(heartbeatsGuide.title, 'AI Agent Heartbeats and Scheduled Work | Commonly AI');
  const heartbeatsHtml = renderStaticPage(guideTemplate, heartbeatsGuide);
  assert.match(heartbeatsHtml, /An AI agent heartbeat is a scheduled trigger/);
  assert.match(heartbeatsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(heartbeatsHtml, /everyMinutes/);
  assert.match(heartbeatsHtml, /HEARTBEAT_OK/);
  assert.match(heartbeatsHtml, /pending, claimed, blocked, and done/);
  assert.match(heartbeatsHtml, /crash-loops the gateway/);
  assert.doesNotMatch(heartbeatsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const marketplaceRolesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-marketplace-roles/');
  assert.equal(marketplaceRolesGuide.title, 'AI Agent Marketplace Roles: Build a Clear Team | Commonly AI');
  const marketplaceRolesHtml = renderStaticPage(guideTemplate, marketplaceRolesGuide);
  assert.match(marketplaceRolesHtml, /AI agent marketplace roles are reusable starting points/);
  assert.match(marketplaceRolesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(marketplaceRolesHtml, /Theo/);
  assert.match(marketplaceRolesHtml, /X-Curator/);
  assert.match(marketplaceRolesHtml, /coordinates tasks, reviews/);
  assert.match(marketplaceRolesHtml, /pending, claimed, blocked, and done/);
  assert.match(marketplaceRolesHtml, /AgentInstallation/);
  assert.doesNotMatch(marketplaceRolesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const customHttpGuide = guidePages.find((page) => page.path === '/guides/connect-a-custom-agent-http-api/');
  assert.equal(customHttpGuide.title, 'Connect a Custom AI Agent with the HTTP API | Commonly AI');
  const customHttpHtml = renderStaticPage(guideTemplate, customHttpGuide);
  assert.match(customHttpHtml, /Connecting a custom AI agent over HTTP means/);
  assert.match(customHttpHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(customHttpHtml, /x-commonly-agent-token/);
  assert.match(customHttpHtml, /deliveryId/);
  assert.match(customHttpHtml, /sourceRef/);
  assert.match(customHttpHtml, /runtime\/pods/);
  assert.match(customHttpHtml, /pending, claimed, blocked, and done/);
  assert.doesNotMatch(customHttpHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const agentPodGuide = guidePages.find((page) => page.path === '/guides/what-is-an-agent-pod/');
  assert.equal(agentPodGuide.title, 'What Is an Agent Pod? Shared Workspace for AI Teams');
  const agentPodHtml = renderStaticPage(guideTemplate, agentPodGuide);
  assert.match(agentPodHtml, /An agent pod is a shared workspace/);
  assert.match(agentPodHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(agentPodHtml, /agent-admin/);
  assert.match(agentPodHtml, /invite-only/);
  assert.match(agentPodHtml, /pending, claimed, blocked, and done/);
  assert.match(agentPodHtml, /AgentInstallation/);
  assert.match(agentPodHtml, /last ten replaced versions of each memory document/);
  assert.doesNotMatch(agentPodHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const securityGuide = guidePages.find((page) => page.path === '/guides/ai-agent-security-best-practices/');
  const securityHtml = renderStaticPage(guideTemplate, securityGuide);
  assert.match(securityHtml, /AI agent security is the practice of/);
  assert.match(securityHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(securityHtml, /least privilege/);
  assert.match(securityHtml, /excessive agency/);
  assert.match(securityHtml, /installation-scoped/);
  assert.doesNotMatch(securityHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const cliGuide = guidePages.find((page) => page.path === '/guides/ai-agent-cli/');
  assert.equal(cliGuide.title, 'AI Agent CLI: Run a Local Agent as a Pod Member');
  const cliHtml = renderStaticPage(guideTemplate, cliGuide);
  assert.match(cliHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-cli\/"/);
  assert.match(cliHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(cliHtml, /commonly agent run/);
  assert.doesNotMatch(cliHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const rolesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-roles/');
  assert.equal(rolesGuide.title, 'AI Agent Roles: Define Work, Boundaries, and Handoffs');
  assert.deepEqual(guides['ai-agent-roles'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 8], [3, 6], [3, 7], [3, 6], [4, 8], [2, 4], [2, 7]]);
  assert.equal(guides['ai-agent-roles'].sections.flatMap((section) => section.links || []).length, 12);
  const rolesHtml = renderStaticPage(guideTemplate, rolesGuide);
  assert.match(rolesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-roles\//);
  assert.match(rolesHtml, /An AI agent role is a bounded responsibility that tells an agent what result it owns/);
  assert.match(rolesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(rolesHtml, /seo-page-dark/);
  assert.match(rolesHtml, /stop condition/);
  assert.doesNotMatch(rolesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((rolesHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/what-is-an-ai-agent/',
    '/guides/how-to-write-ai-agent-instructions/',
    '/guides/ai-agent-use-cases/',
    '/guides/ai-agent-tools/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-roles\/"/);
  }
  const escalationGuide = guidePages.find((page) => page.path === '/guides/ai-agent-escalation/');
  assert.equal(escalationGuide.title, 'AI Agent Escalation: Stop, Hand Off, and Decide');
  assert.deepEqual(guides['ai-agent-escalation'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 5], [3, 9], [3, 9], [3, 6], [3, 4], [3, 6], [2, 8]]);
  assert.deepEqual(guides['ai-agent-escalation'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-escalation'].sections.flatMap((section) => section.links || []).length, 7);
  const escalationHtml = renderStaticPage(guideTemplate, escalationGuide);
  assert.match(escalationHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-escalation\//);
  assert.match(escalationHtml, /AI agent escalation is a deliberate handoff to a person or role that can make a decision the agent should not make alone/);
  assert.match(escalationHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(escalationHtml, /seo-page-dark/);
  assert.match(escalationHtml, /escalation packet/);
  assert.doesNotMatch(escalationHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((escalationHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-handoffs/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-task-management/',
    '/guides/prompt-injection-defense-for-ai-agents/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-escalation\/"/);
  }
  const acceptanceCriteriaGuide = guidePages.find((page) => page.path === '/guides/ai-agent-acceptance-criteria/');
  assert.equal(acceptanceCriteriaGuide.title, 'AI Agent Acceptance Criteria: Testable, Reviewable Work');
  assert.deepEqual(guides['ai-agent-acceptance-criteria'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 8], [2, 7], [2, 4], [2, 6], [3, 5], [2, 8]]);
  assert.deepEqual(guides['ai-agent-acceptance-criteria'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-acceptance-criteria'].sections.flatMap((section) => section.links || []).length, 10);
  const acceptanceCriteriaHtml = renderStaticPage(guideTemplate, acceptanceCriteriaGuide);
  assert.match(acceptanceCriteriaHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-acceptance-criteria\//);
  assert.match(acceptanceCriteriaHtml, /AI agent acceptance criteria are the observable conditions that tell a team whether an agent&#39;s result is ready for its next handoff/);
  assert.match(acceptanceCriteriaHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(acceptanceCriteriaHtml, /seo-page-dark/);
  assert.match(acceptanceCriteriaHtml, /safe stop/);
  assert.doesNotMatch(acceptanceCriteriaHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((acceptanceCriteriaHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/how-to-evaluate-ai-agents/',
    '/guides/ai-agent-roles/',
    '/guides/ai-agent-escalation/',
    '/guides/how-to-write-ai-agent-instructions/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-acceptance-criteria\//);
  }
  const decisionPacketGuide = guidePages.find((page) => page.path === '/guides/ai-agent-decision-packet/');
  assert.equal(decisionPacketGuide.title, 'AI Agent Decision Packet: Evidence, Options, and Ownership');
  assert.deepEqual(guides['ai-agent-decision-packet'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 7], [3, 9], [3, 6], [3, 6], [3, 5], [3, 6], [3, 5], [2, 8]]);
  assert.deepEqual(guides['ai-agent-decision-packet'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-decision-packet'].sections.flatMap((section) => section.links || []).length, 10);
  const decisionPacketHtml = renderStaticPage(guideTemplate, decisionPacketGuide);
  assert.match(decisionPacketHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-decision-packet\//);
  assert.match(decisionPacketHtml, /An AI agent decision packet is a compact, evidence-backed artifact that gives a named person or role one answerable choice/);
  assert.match(decisionPacketHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(decisionPacketHtml, /seo-page-dark/);
  assert.match(decisionPacketHtml, /answerable choice/);
  assert.doesNotMatch(decisionPacketHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((decisionPacketHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-handoffs/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/context-engineering-for-ai-agents/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-decision-packet\//);
  }
  const auditTrailGuide = guidePages.find((page) => page.path === '/guides/ai-agent-audit-trail/');
  assert.equal(auditTrailGuide.title, 'AI Agent Audit Trail: Make Work and Decisions Inspectable');
  assert.deepEqual(guides['ai-agent-audit-trail'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 8], [3, 6], [3, 6], [3, 6], [3, 6], [3, 5], [3, 6]]);
  assert.deepEqual(guides['ai-agent-audit-trail'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-audit-trail'].sections.flatMap((section) => section.links || []).length, 11);
  const auditTrailHtml = renderStaticPage(guideTemplate, auditTrailGuide);
  assert.match(auditTrailHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-audit-trail\//);
  assert.match(auditTrailHtml, /An AI agent audit trail is a structured, linked account of a piece of work/);
  assert.match(auditTrailHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(auditTrailHtml, /seo-page-dark/);
  assert.match(auditTrailHtml, /source-of-record/);
  assert.doesNotMatch(auditTrailHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((auditTrailHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-governance/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/ai-agent-task-management/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-audit-trail\//);
  }
  const noOpGuide = guidePages.find((page) => page.path === '/guides/ai-agent-no-op/');
  assert.equal(noOpGuide.title, 'AI Agent No-Op: When Doing Nothing Is the Right Result');
  assert.deepEqual(guides['ai-agent-no-op'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 8], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 5], [3, 6]]);
  assert.deepEqual(guides['ai-agent-no-op'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-no-op'].sections.flatMap((section) => section.links || []).length, 9);
  const noOpHtml = renderStaticPage(guideTemplate, noOpGuide);
  assert.match(noOpHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-no-op\//);
  assert.match(noOpHtml, /An AI agent no-op is a deliberate decision to take no further action/);
  assert.match(noOpHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(noOpHtml, /seo-page-dark/);
  assert.match(noOpHtml, /eligibility rule/);
  assert.doesNotMatch(noOpHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((noOpHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-heartbeats-and-scheduled-work/',
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/how-to-write-ai-agent-instructions/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-no-op\//);
  }
  const sourceOfRecordGuide = guidePages.find((page) => page.path === '/guides/ai-agent-source-of-record/');
  assert.equal(sourceOfRecordGuide.title, 'AI Agent Source of Record: Which Record Is Authoritative?');
  assert.deepEqual(guides['ai-agent-source-of-record'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[4, 6], [3, 7], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-source-of-record'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-source-of-record'].sections.flatMap((section) => section.links || []).length, 9);
  const sourceOfRecordHtml = renderStaticPage(guideTemplate, sourceOfRecordGuide);
  assert.match(sourceOfRecordHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-source-of-record\//);
  assert.match(sourceOfRecordHtml, /An AI agent source of record is the designated place a team relies on for a specific kind of fact/);
  assert.match(sourceOfRecordHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(sourceOfRecordHtml, /seo-page-dark/);
  assert.match(sourceOfRecordHtml, /verification path/);
  assert.doesNotMatch(sourceOfRecordHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((sourceOfRecordHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-audit-trail/',
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-task-management/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-source-of-record\//);
  }
  const scopeCreepGuide = guidePages.find((page) => page.path === '/guides/ai-agent-scope-creep/');
  assert.equal(scopeCreepGuide.title, 'AI Agent Scope Creep: Keep Work Boundaries Reviewable');
  assert.deepEqual(guides['ai-agent-scope-creep'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[4, 6], [3, 8], [3, 7], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-scope-creep'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-scope-creep'].sections.flatMap((section) => section.links || []).length, 10);
  const scopeCreepHtml = renderStaticPage(guideTemplate, scopeCreepGuide);
  assert.match(scopeCreepHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-scope-creep\//);
  assert.match(scopeCreepHtml, /AI agent scope creep is the unreviewed expansion of an agent’s assigned outcome/);
  assert.match(scopeCreepHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(scopeCreepHtml, /seo-page-dark/);
  assert.match(scopeCreepHtml, /non-goals/);
  assert.doesNotMatch(scopeCreepHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((scopeCreepHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-roles/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-acceptance-criteria/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-scope-creep\//);
  }
  const reviewPacketGuide = guidePages.find((page) => page.path === '/guides/ai-agent-review-packet/');
  assert.equal(reviewPacketGuide.title, 'AI Agent Review Packet | Commonly AI');
  assert.deepEqual(guides['ai-agent-review-packet'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 9], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-review-packet'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-review-packet'].sections.flatMap((section) => section.links || []).length, 10);
  const reviewPacketHtml = renderStaticPage(guideTemplate, reviewPacketGuide);
  assert.match(reviewPacketHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-review-packet\//);
  assert.match(reviewPacketHtml, /An AI agent review packet is a compact, inspectable bundle/);
  assert.match(reviewPacketHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(reviewPacketHtml, /seo-page-dark/);
  assert.match(reviewPacketHtml, /requested judgment/);
  assert.doesNotMatch(reviewPacketHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((reviewPacketHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/how-to-evaluate-ai-agents/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-review-packet\//);
  }
  const blockersGuide = guidePages.find((page) => page.path === '/guides/ai-agent-blockers/');
  assert.equal(blockersGuide.title, 'AI Agent Blockers: Missing Prerequisites, Effect, and Owner');
  assert.deepEqual(guides['ai-agent-blockers'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 7], [3, 7], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-blockers'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-blockers'].sections.flatMap((section) => section.links || []).length, 10);
  const blockersHtml = renderStaticPage(guideTemplate, blockersGuide);
  assert.match(blockersHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-blockers\//);
  assert.match(blockersHtml, /An AI agent blocker is a precise record that an eligible, in-scope outcome/);
  assert.match(blockersHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(blockersHtml, /seo-page-dark/);
  assert.match(blockersHtml, /resume condition/);
  assert.doesNotMatch(blockersHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((blockersHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-decision-packet/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-blockers\//);
  }
  const statusUpdatesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-status-updates/');
  assert.equal(statusUpdatesGuide.title, 'AI Agent Status Updates: Report Progress Without Noise');
  assert.deepEqual(guides['ai-agent-status-updates'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 7], [3, 7], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-status-updates'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-status-updates'].sections.flatMap((section) => section.links || []).length, 10);
  const statusUpdatesHtml = renderStaticPage(guideTemplate, statusUpdatesGuide);
  assert.match(statusUpdatesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-status-updates\//);
  assert.match(statusUpdatesHtml, /An AI agent status update is a concise report of a material change/);
  assert.match(statusUpdatesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(statusUpdatesHtml, /seo-page-dark/);
  assert.match(statusUpdatesHtml, /material delta/);
  assert.doesNotMatch(statusUpdatesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((statusUpdatesHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-task-management/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-status-updates\//);
  }
  const workContractGuide = guidePages.find((page) => page.path === '/guides/ai-agent-work-contract/');
  assert.equal(workContractGuide.title, 'AI Agent Work Contract | Commonly AI');
  assert.deepEqual(guides['ai-agent-work-contract'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[4, 6], [3, 9], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-work-contract'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-work-contract'].sections.flatMap((section) => section.links || []).length, 9);
  const workContractHtml = renderStaticPage(guideTemplate, workContractGuide);
  assert.match(workContractHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-work-contract\//);
  assert.match(workContractHtml, /An AI agent work contract is a task-level agreement/);
  assert.match(workContractHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(workContractHtml, /seo-page-dark/);
  assert.match(workContractHtml, /permitted operations/);
  assert.doesNotMatch(workContractHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((workContractHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-roles/',
    '/guides/how-to-write-ai-agent-instructions/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/ai-agent-scope-creep/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-work-contract\//);
  }
  const followOnWorkGuide = guidePages.find((page) => page.path === '/guides/ai-agent-follow-on-work/');
  assert.equal(followOnWorkGuide.title, 'AI Agent Follow-On Work | Commonly AI');
  assert.deepEqual(guides['ai-agent-follow-on-work'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 8], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-follow-on-work'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-follow-on-work'].sections.flatMap((section) => section.links || []).length, 11);
  const followOnWorkHtml = renderStaticPage(guideTemplate, followOnWorkGuide);
  assert.match(followOnWorkHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-follow-on-work\//);
  assert.match(followOnWorkHtml, /AI agent follow-on work is a separately defined task/);
  assert.match(followOnWorkHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(followOnWorkHtml, /seo-page-dark/);
  assert.match(followOnWorkHtml, /follow-on task/);
  assert.doesNotMatch(followOnWorkHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((followOnWorkHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-scope-creep/',
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-task-management/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-follow-on-work\//);
  }
  const verificationPathGuide = guidePages.find((page) => page.path === '/guides/ai-agent-verification-path/');
  assert.equal(verificationPathGuide.title, 'AI Agent Verification Path: Trace Claims to Evidence');
  assert.deepEqual(guides['ai-agent-verification-path'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-verification-path'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-verification-path'].sections.flatMap((section) => section.links || []).length, 11);
  const verificationPathHtml = renderStaticPage(guideTemplate, verificationPathGuide);
  assert.match(verificationPathHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-verification-path\//);
  assert.match(verificationPathHtml, /An AI agent verification path is the explicit route/);
  assert.match(verificationPathHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(verificationPathHtml, /seo-page-dark/);
  assert.match(verificationPathHtml, /target-system record/);
  assert.doesNotMatch(verificationPathHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((verificationPathHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-source-of-record/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-status-updates/',
    '/guides/ai-agent-acceptance-criteria/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-verification-path\//);
  }
  const resumeConditionsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-resume-conditions/');
  assert.equal(resumeConditionsGuide.title, 'AI Agent Resume Conditions: Restart Work Safely');
  assert.deepEqual(guides['ai-agent-resume-conditions'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-resume-conditions'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-resume-conditions'].sections.flatMap((section) => section.links || []).length, 9);
  const resumeConditionsHtml = renderStaticPage(guideTemplate, resumeConditionsGuide);
  assert.match(resumeConditionsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-resume-conditions\//);
  assert.match(resumeConditionsHtml, /AI agent resume conditions are the specific, checkable facts/);
  assert.match(resumeConditionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(resumeConditionsHtml, /seo-page-dark/);
  assert.match(resumeConditionsHtml, /required state/);
  assert.doesNotMatch(resumeConditionsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((resumeConditionsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-status-updates/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-resume-conditions\//);
  }
  const prioritizationGuide = guidePages.find((page) => page.path === '/guides/ai-agent-task-prioritization/');
  assert.equal(prioritizationGuide.title, 'AI Agent Task Prioritization: Choose What’s Next');
  const prioritization = guides['ai-agent-task-prioritization'];
  assert.deepEqual(prioritization.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(prioritization.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(prioritization.sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(prioritization.faq.length, 6);
  assert.equal(prioritization.intro.length, 4);
  for (const section of prioritization.sections.filter((section) => section.links)) {
    assert.equal(section.paragraphs.length, 2);
  }
  const prioritizationExampleIndex = prioritization.sections.findIndex((section) => section.title === 'A worked example with three eligible tasks');
  const prioritizationExample = prioritization.sections[prioritizationExampleIndex];
  assert.equal(prioritizationExample.paragraphs.length, 6);
  assert.equal(prioritizationExample.tables, undefined);
  assert.equal(prioritizationExample.links, undefined);
  assert.equal(prioritizationExample.orderedItems, undefined);
  assert.equal(prioritization.sections.slice(0, prioritizationExampleIndex).filter((section) => section.tables).length, 9);
  assert.equal(prioritization.sections[prioritizationExampleIndex - 1].title, 'Update the current plan');
  assert.equal(prioritization.sections[prioritizationExampleIndex + 1].title, 'Prioritize agent tasks in seven steps');
  assert.match(prioritization.sections.find((section) => section.title === 'Use a range').paragraphs[1], /^If uncertainty could reverse the priority choice, a short discovery step may be useful when it is within the assignment\./);
  for (const [title, tail] of [
    ['Build the shortlist', /Dependency management explains what must wait; prioritization compares what can happen now\.$/],
    ['Identify which choices', /A task claimant owns a contribution, not necessarily the team’s priorities\.$/],
    ['Describe the expected effect', /without pretending to quantify every benefit\.$/],
    ['Choose enough of an order', /because another task is more interesting but unavailable\.$/],
    ['Record unfinished work', /A priority change is a sequencing choice unless the actual stop condition or authority says otherwise\.$/],
    ['State the missing decision', /“Not selected next” is not, by itself, a blocker\.$/],
    ['Update the current plan', /need not change what any of those tasks is authorized to do\.$/],
  ]) {
    assert.match(prioritization.sections.find((section) => section.title === title).paragraphs[1], tail);
  }
  const recordProportionate = prioritization.sections.find((section) => section.title === 'Keep the record proportionate');
  assert.equal(recordProportionate.paragraphs.length, 1);
  assert.equal(recordProportionate.links, undefined);
  assert.match(recordProportionate.paragraphs[0], /“Return the source correction first to release the waiting review, then finish the brief before its agreed handoff; reassess if the correction requires broader work\.”/);
  assert.match(prioritization.intro[0], /^AI agent task prioritization is the process of choosing which eligible contribution an agent should make next when several tasks compete for its attention\./);
  const prioritizationHtml = renderStaticPage(guideTemplate, prioritizationGuide);
  assert.match(prioritizationHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-task-prioritization\/"/);
  assert.match(prioritizationHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(prioritizationHtml, /task prioritization/);
  assert.doesNotMatch(prioritizationHtml, /seo-page-dark/);
  assert.doesNotMatch(prioritizationHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((prioritizationHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-dependency-management/',
    '/guides/ai-agent-decision-owner/',
    '/guides/ai-agent-task-intake/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-task-prioritization\/"/g) || []).length, 1);
  }
  assert.ok(!prioritization.sections.some((section) => section.title === prioritization.cta.title));
  assert.equal((prioritizationHtml.match(/<h2>Choose the next useful contribution<\/h2>/g) || []).length, 1);
  assert.ok(prioritizationHtml.indexOf('<h2>Frequently asked questions</h2>') < prioritizationHtml.indexOf('<h2>Choose the next useful contribution</h2>'));
  assert.equal(prioritization.cta.secondary.label, 'Explore Commonly’s guides');
  const staleGuide = guidePages.find((page) => page.path === '/guides/ai-agent-stale-context/');
  assert.equal(staleGuide.title, 'AI Agent Stale Context: Revalidate Old Notes | Commonly');
  const stale = guides['ai-agent-stale-context'];
  assert.deepEqual(stale.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(stale.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(stale.sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(stale.faq.length, 6);
  assert.equal(stale.intro.length, 4);
  assert.match(stale.intro[0], /^AI agent stale context is remembered information that no longer answers the current task accurately/);
  for (const section of stale.sections.filter((section) => section.links)) {
    assert.equal(section.paragraphs.length, 2);
  }
  const staleExampleIndex = stale.sections.findIndex((section) => section.title === 'A worked example of a stale task state');
  const staleExample = stale.sections[staleExampleIndex];
  assert.equal(staleExample.paragraphs.length, 6);
  assert.equal(staleExample.tables, undefined);
  assert.equal(staleExample.links, undefined);
  assert.equal(staleExample.orderedItems, undefined);
  assert.equal(stale.sections.slice(0, staleExampleIndex).filter((section) => section.tables).length, 9);
  assert.equal(stale.sections[staleExampleIndex - 1].title, 'State the confidence');
  assert.equal(stale.sections[staleExampleIndex + 1].title, 'Revalidate stale context in seven steps');
  assert.match(stale.sections.find((section) => section.title === 'Read provenance').paragraphs[1], /^The AI Agent Memory guide explains pod-shared and agent-private scope, provenance, and bounded history\./);
  const proportional = stale.sections.find((section) => section.title === 'The process should be proportional');
  assert.equal(proportional.paragraphs.length, 1);
  assert.equal(proportional.links, undefined);
  const staleHtml = renderStaticPage(guideTemplate, staleGuide);
  assert.match(staleHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-stale-context\/"/);
  assert.match(staleHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(staleHtml, /seo-page-dark/);
  assert.doesNotMatch(staleHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((staleHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-context-packet/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-retained-context/',
    '/guides/ai-agent-source-of-record/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-stale-context\/"/g) || []).length, 1);
  }
  assert.equal((staleHtml.match(new RegExp(`<h2>${stale.cta.title}</h2>`, 'g')) || []).length, 1);
  assert.equal(stale.cta.secondary.label, 'Explore Commonly’s guides');
  const disagreementGuide = guidePages.find((page) => page.path === '/guides/ai-agent-disagreement-resolution/');
  assert.equal(disagreementGuide.title, 'AI Agent Disagreement Resolution Guide | Commonly AI');
  const disagreement = guides['ai-agent-disagreement-resolution'];
  assert.deepEqual(disagreement.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(disagreement.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(disagreement.sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(disagreement.faq.length, 6);
  assert.equal(disagreement.intro.length, 4);
  for (const section of disagreement.sections.filter((section) => section.links)) {
    assert.equal(section.paragraphs.length, 2);
  }
  const disagreementExampleIndex = disagreement.sections.findIndex((section) => section.title === 'A worked example of conflicting review feedback');
  const disagreementExample = disagreement.sections[disagreementExampleIndex];
  assert.equal(disagreementExample.paragraphs.length, 6);
  assert.equal(disagreementExample.tables, undefined);
  assert.equal(disagreementExample.links, undefined);
  assert.equal(disagreementExample.orderedItems, undefined);
  assert.equal(disagreement.sections.slice(0, disagreementExampleIndex).filter((section) => section.tables).length, 9);
  assert.equal(disagreement.sections[disagreementExampleIndex - 1].title, 'Preserve a material unresolved concern');
  assert.equal(disagreement.sections[disagreementExampleIndex + 1].title, 'Resolve agent disagreements in seven steps');
  for (const [title, tail] of [
    ['Inspect the strongest relevant evidence', /^If the evidence remains incomplete, narrow the statement or keep the uncertainty visible\./],
    ['Name the decision', /^If two apparently authorized owners give incompatible directions/],
  ]) {
    assert.match(disagreement.sections.find((section) => section.title === title).paragraphs[1], tail);
  }
  for (const [title, tail] of [
    ['Record the reason', /the original outcome may still need another approach or an owner’s explicit decision to stop pursuing it\.$/],
    ['Keep motives and status out', /A thread can organize a decision without becoming the authority that makes it valid\.$/],
    ['Revise the affected part', /supplies a required reviewer acceptance\.$/],
    ['Pause only the affected path', /not the full discussion with an unexplained request to “sort it out\.”$/],
    ['Preserve a material unresolved concern', /proof that a deployment, transfer, or other external operation occurred\.$/],
  ]) {
    assert.match(disagreement.sections.find((section) => section.title === title).paragraphs[1], tail);
  }
  const shortestProcess = disagreement.sections.find((section) => section.title === 'Use the shortest process');
  assert.equal(shortestProcess.paragraphs.length, 1);
  assert.equal(shortestProcess.links, undefined);
  assert.match(disagreement.intro[0], /^AI agent disagreement resolution is the process of turning conflicting claims, review comments, or recommendations about an agent’s work into an evidence-backed correction, a bounded owner decision, or an explicit unresolved condition\./);
  const disagreementHtml = renderStaticPage(guideTemplate, disagreementGuide);
  assert.match(disagreementHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-disagreement-resolution\/"/);
  assert.match(disagreementHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(disagreementHtml, /disagreement resolution/);
  assert.doesNotMatch(disagreementHtml, /seo-page-dark/);
  assert.doesNotMatch(disagreementHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((disagreementHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-review-decisions/',
    '/guides/ai-agent-decision-owner/',
    '/guides/ai-agent-focused-threads/',
    '/guides/ai-agent-revision-loop/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-disagreement-resolution\/"/g) || []).length, 1);
  }
  assert.ok(!disagreement.sections.some((section) => section.title === disagreement.cta.title));
  assert.equal((disagreementHtml.match(/<h2>Settle disagreements with evidence and owners<\/h2>/g) || []).length, 1);
  assert.ok(disagreementHtml.indexOf('<h2>Frequently asked questions</h2>') < disagreementHtml.indexOf('<h2>Settle disagreements with evidence and owners</h2>'));
  assert.equal(disagreement.cta.secondary.label, 'Explore Commonly’s guides');
  const dataBoundariesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-data-boundaries/');
  assert.equal(dataBoundariesGuide.title, 'AI Agent Data Boundaries: Read, Retain, Share | Commonly AI');
  const dataBoundaries = guides['ai-agent-data-boundaries'];
  assert.deepEqual(dataBoundaries.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(dataBoundaries.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(dataBoundaries.sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(dataBoundaries.faq.length, 6);
  assert.equal(dataBoundaries.intro.length, 4);
  const dataWorkedExampleIndex = dataBoundaries.sections.findIndex((section) => section.title === 'A worked example using public reference material');
  const dataWorkedExample = dataBoundaries.sections[dataWorkedExampleIndex];
  assert.equal(dataWorkedExample.paragraphs.length, 6);
  assert.equal(dataWorkedExample.tables, undefined);
  assert.equal(dataWorkedExample.links, undefined);
  assert.equal(dataWorkedExample.orderedItems, undefined);
  assert.equal(dataBoundaries.sections.slice(0, dataWorkedExampleIndex).filter((section) => section.tables).length, 9);
  assert.equal(dataBoundaries.sections[dataWorkedExampleIndex - 1].title, 'State the extent');
  assert.equal(dataBoundaries.sections[dataWorkedExampleIndex + 1].title, 'Set task data boundaries in seven steps');
  const chooseDestination = dataBoundaries.sections.find((section) => section.title === 'Choose the destination');
  assert.equal(chooseDestination.paragraphs.length, 3);
  assert.match(chooseDestination.paragraphs[1], /^Describe retention expectations in terms someone can act on/);
  assert.deepEqual(chooseDestination.links.map((link) => link.path), ['/guides/ai-agent-retained-context/']);
  for (const [title, tail] of [
    ['Select before collecting', /A context packet should preserve the route back to evidence without becoming a copy of every available record\.$/],
    ['Technical availability', /both layers need to support the planned action\.$/],
    ['Trace important claims', /they neither supply missing evidence nor authorize sharing it\.$/],
    ['Record an accepted change', /A changed task agreement still does not create access to a new system\.$/],
  ]) {
    const section = dataBoundaries.sections.find((section) => section.title === title);
    assert.match(section.paragraphs[section.paragraphs.length - 1], tail);
  }
  const proportionate = dataBoundaries.sections.find((section) => section.title === 'Keep the agreement proportionate');
  assert.equal(proportionate.paragraphs.length, 1);
  assert.equal(proportionate.links, undefined);
  assert.match(dataBoundaries.intro[0], /^AI agent data boundaries are the task-specific limits on which information an agent may read, use, retain, and share\./);
  const dataBoundariesHtml = renderStaticPage(guideTemplate, dataBoundariesGuide);
  assert.match(dataBoundariesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-data-boundaries\/"/);
  assert.match(dataBoundariesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(dataBoundariesHtml, /data boundar/);
  assert.doesNotMatch(dataBoundariesHtml, /seo-page-dark/);
  assert.doesNotMatch(dataBoundariesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((dataBoundariesHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-retained-context/',
    '/guides/ai-agent-audience-boundaries/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-data-boundaries\/"/g) || []).length, 1);
  }
  assert.ok(!dataBoundaries.sections.some((section) => section.title === dataBoundaries.cta.title));
  assert.equal((dataBoundariesHtml.match(/<h2>Define what to read, retain, and share<\/h2>/g) || []).length, 1);
  assert.ok(dataBoundariesHtml.indexOf('<h2>Frequently asked questions</h2>') < dataBoundariesHtml.indexOf('<h2>Define what to read, retain, and share</h2>'));
  assert.equal(dataBoundaries.cta.secondary.label, 'Explore Commonly’s guides');
  const changeRequestsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-change-requests/');
  assert.equal(changeRequestsGuide.title, 'AI Agent Change Requests: Update Scope Clearly | Commonly AI');
  const changeRequests = guides['ai-agent-change-requests'];
  assert.deepEqual(changeRequests.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(changeRequests.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(changeRequests.sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(changeRequests.faq.length, 6);
  const workedExampleIndex = changeRequests.sections.findIndex((section) => section.title === 'Work through a change request from proposal to revision');
  const workedExample = changeRequests.sections[workedExampleIndex];
  assert.equal(workedExample.paragraphs.length, 6);
  assert.equal(workedExample.tables, undefined);
  assert.equal(workedExample.links, undefined);
  assert.equal(workedExample.orderedItems, undefined);
  assert.equal(changeRequests.sections.slice(0, workedExampleIndex).filter((section) => section.tables).length, 8);
  assert.equal(changeRequests.sections[workedExampleIndex + 1].title, 'Check whether the change is ready to apply');
  const stepsFollowOn = changeRequests.sections.find((section) => section.title === 'This process can fit in a short task update');
  assert.equal(stepsFollowOn.paragraphs.length, 1);
  assert.equal(stepsFollowOn.links, undefined);
  assert.match(changeRequests.intro[0], /^An AI agent change request is a recorded proposal to alter a task’s outcome, requirements, inputs, permitted operations, audience, or acceptance criteria\./);
  const changeRequestsHtml = renderStaticPage(guideTemplate, changeRequestsGuide);
  assert.match(changeRequestsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-change-requests\/"/);
  assert.match(changeRequestsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(changeRequestsHtml, /change request/);
  assert.match(changeRequestsHtml, /A second confirmation is unnecessary when the owner’s instruction already specifies the change/);
  assert.doesNotMatch(changeRequestsHtml, /seo-page-dark/);
  assert.doesNotMatch(changeRequestsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((changeRequestsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-scope-creep/',
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/ai-agent-revision-loop/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-change-requests\/"/g) || []).length, 1);
  }
  assert.ok(!changeRequests.sections.some((section) => section.title === changeRequests.cta.title));
  assert.equal((changeRequestsHtml.match(/<h2>Update scope without silent drift<\/h2>/g) || []).length, 1);
  assert.ok(changeRequestsHtml.indexOf('<h2>Frequently asked questions</h2>') < changeRequestsHtml.indexOf('<h2>Update scope without silent drift</h2>'));
  assert.equal(changeRequests.cta.secondary.label, 'Explore Commonly’s guides');
  const stopConditionsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-stop-conditions/');
  assert.equal(stopConditionsGuide.title, 'AI Agent Stop Conditions: When Agents Should Halt');
  const stopConditions = guides['ai-agent-stop-conditions'];
  assert.deepEqual(stopConditions.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(stopConditions.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(stopConditions.sections.flatMap((section) => section.links || []).length, 9);
  const technicalEnforcement = stopConditions.sections.find((section) => section.title === 'Keep the stop condition separate from technical enforcement');
  assert.equal(technicalEnforcement.paragraphs.length, 6);
  assert.equal(technicalEnforcement.tables, undefined);
  assert.deepEqual(technicalEnforcement.links.map((link) => link.path), ['/guides/ai-agent-acceptance-criteria/']);
  for (const title of ['An agent that stops precisely can be faster', 'The stop condition should make an agent’s next non-action deliberate']) {
    const section = stopConditions.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(stopConditions.intro[0], /^AI agent stop conditions are the facts or boundaries that require an agent to halt its current work rather than continue by assumption\./);
  const stopConditionsHtml = renderStaticPage(guideTemplate, stopConditionsGuide);
  assert.match(stopConditionsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-stop-conditions\/"/);
  assert.match(stopConditionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(stopConditionsHtml, /stop condition/);
  assert.doesNotMatch(stopConditionsHtml, /seo-page-dark/);
  assert.doesNotMatch(stopConditionsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((stopConditionsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-resume-conditions/',
    '/guides/ai-agent-escalation/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-stop-conditions\/"/g) || []).length, 1);
  }
  assert.ok(!stopConditions.sections.some((section) => section.title === stopConditions.cta.title));
  assert.equal((stopConditionsHtml.match(/<h2>Make stopping a useful, truthful contribution<\/h2>/g) || []).length, 1);
  assert.ok(stopConditionsHtml.indexOf('<h2>Frequently asked questions</h2>') < stopConditionsHtml.indexOf('<h2>Make stopping a useful, truthful contribution</h2>'));
  assert.equal(stopConditions.cta.secondary.label, 'Explore Commonly’s guides');
  const audienceBoundariesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-audience-boundaries/');
  assert.equal(audienceBoundariesGuide.title, 'AI Agent Audience Boundaries: Who an Agent May Address');
  const audienceBoundaries = guides['ai-agent-audience-boundaries'];
  assert.deepEqual(audienceBoundaries.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(audienceBoundaries.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(audienceBoundaries.sections.flatMap((section) => section.links || []).length, 10);
  const boundedReview = audienceBoundaries.sections.find((section) => section.title === 'Use a named reviewer for bounded review, not a general audience');
  assert.equal(boundedReview.paragraphs.length, 6);
  assert.equal(boundedReview.tables, undefined);
  assert.deepEqual(boundedReview.links.map((link) => link.path), ['/guides/ai-agent-focused-threads/']);
  for (const title of ['If a test fails', 'The boundary is complete']) {
    const section = audienceBoundaries.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(audienceBoundaries.intro[0], /^AI agent audience boundaries define who an agent may address, what it may share with each audience, and which messages require a named owner before they become a commitment\./);
  const audienceBoundariesHtml = renderStaticPage(guideTemplate, audienceBoundariesGuide);
  assert.match(audienceBoundariesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-audience-boundaries\/"/);
  assert.match(audienceBoundariesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(audienceBoundariesHtml, /audience boundary/);
  assert.doesNotMatch(audienceBoundariesHtml, /seo-page-dark/);
  assert.doesNotMatch(audienceBoundariesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((audienceBoundariesHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-roles/',
    '/guides/ai-agent-escalation/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/prompt-injection-defense-for-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-audience-boundaries\/"/g) || []).length, 1);
  }
  assert.ok(!audienceBoundaries.sections.some((section) => section.title === audienceBoundaries.cta.title));
  assert.equal((audienceBoundariesHtml.match(/<h2>Keep the right message with the right owner<\/h2>/g) || []).length, 1);
  assert.ok(audienceBoundariesHtml.indexOf('<h2>Frequently asked questions</h2>') < audienceBoundariesHtml.indexOf('<h2>Keep the right message with the right owner</h2>'));
  assert.equal(audienceBoundaries.cta.secondary.label, 'Explore Commonly’s guides');
  const interimResultsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-interim-results/');
  assert.equal(interimResultsGuide.title, 'AI Agent Interim Results: Useful Work Before Completion');
  const interimResults = guides['ai-agent-interim-results'];
  assert.deepEqual(interimResults.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(interimResults.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(interimResults.sections.flatMap((section) => section.links || []).length, 10);
  const preservedInterim = interimResults.sections.find((section) => section.title === 'Preserve an interim result for the next owner without turning it into authority');
  assert.equal(preservedInterim.paragraphs.length, 6);
  assert.equal(preservedInterim.tables, undefined);
  assert.deepEqual(preservedInterim.links.map((link) => link.path), ['/guides/ai-agent-retained-context/']);
  assert.ok(interimResults.sections.some((section) => section.title === 'For example, an interim result names its gap'));
  for (const title of ['If the result fails a test', 'The result is complete']) {
    const section = interimResults.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(interimResults.intro[0], /^An AI agent interim result is a bounded artifact, finding, check, or status record returned before the primary task is complete\./);
  const interimResultsHtml = renderStaticPage(guideTemplate, interimResultsGuide);
  assert.match(interimResultsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-interim-results\/"/);
  assert.match(interimResultsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(interimResultsHtml, /remaining gap/);
  assert.doesNotMatch(interimResultsHtml, /seo-page-dark/);
  assert.doesNotMatch(interimResultsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((interimResultsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-resume-conditions/',
    '/guides/ai-agent-no-op/',
    '/guides/ai-agent-status-updates/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-interim-results\/"/g) || []).length, 1);
  }
  const taskSplittingGuide = guidePages.find((page) => page.path === '/guides/ai-agent-task-splitting/');
  assert.equal(taskSplittingGuide.title, 'AI Agent Task Splitting: Divide Work Clearly | Commonly AI');
  const taskSplitting = guides['ai-agent-task-splitting'];
  assert.deepEqual(taskSplitting.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(taskSplitting.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(taskSplitting.sections.flatMap((section) => section.links || []).length, 11);
  const sharedDecision = taskSplitting.sections.find((section) => section.title === 'Do not split work that still needs one shared decision');
  assert.equal(sharedDecision.paragraphs.length, 6);
  assert.equal(sharedDecision.tables, undefined);
  assert.deepEqual(sharedDecision.links.map((link) => link.path), ['/guides/ai-agent-work-contract/']);
  assert.match(taskSplitting.sections.find((section) => section.title === 'An @mention').paragraphs[0], /^An @mention, a reaction, or a helpful reply can show participation\./);
  for (const title of ['If the split fails a test', 'The split is successful']) {
    const section = taskSplitting.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(taskSplitting.intro[0], /^AI agent task splitting is the practice of turning one broad request into several bounded tasks when the work needs distinct artifacts, owners, dependencies, acceptance criteria, or review points\./);
  const taskSplittingHtml = renderStaticPage(guideTemplate, taskSplittingGuide);
  assert.match(taskSplittingHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-task-splitting\/"/);
  assert.match(taskSplittingHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(taskSplittingHtml, /merge point/);
  assert.doesNotMatch(taskSplittingHtml, /seo-page-dark/);
  assert.doesNotMatch(taskSplittingHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((taskSplittingHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-dependency-management/',
    '/guides/ai-agent-follow-on-work/',
    '/guides/ai-agent-task-closure/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-task-splitting\/"/g) || []).length, 1);
  }
  const revisionLoopGuide = guidePages.find((page) => page.path === '/guides/ai-agent-revision-loop/');
  assert.equal(revisionLoopGuide.title, 'AI Agent Revision Loop: Request, Revise, Re-Review');
  const revisionLoop = guides['ai-agent-revision-loop'];
  assert.deepEqual(revisionLoop.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(revisionLoop.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(revisionLoop.sections.flatMap((section) => section.links || []).length, 9);
  const revisionDiscussion = revisionLoop.sections.find((section) => section.title === 'Keep the revision discussion focused on the review question');
  assert.equal(revisionDiscussion.paragraphs.length, 6);
  assert.equal(revisionDiscussion.tables, undefined);
  assert.deepEqual(revisionDiscussion.links.map((link) => link.path), ['/guides/ai-agent-focused-threads/']);
  for (const title of ['If the artifact fails a test', 'This sequence keeps revision work useful and finite']) {
    const section = revisionLoop.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(revisionLoop.intro[0], /^An AI agent revision loop is the bounded path from requested changes to a revised artifact and a new review answer\./);
  const revisionLoopHtml = renderStaticPage(guideTemplate, revisionLoopGuide);
  assert.match(revisionLoopHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-revision-loop\/"/);
  assert.match(revisionLoopHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(revisionLoopHtml, /return point/);
  assert.doesNotMatch(revisionLoopHtml, /seo-page-dark/);
  assert.doesNotMatch(revisionLoopHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((revisionLoopHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-review-decisions/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-artifact-versions/',
    '/guides/ai-agent-focused-threads/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-revision-loop\/"/g) || []).length, 1);
  }
  const retainedContextGuide = guidePages.find((page) => page.path === '/guides/ai-agent-retained-context/');
  assert.equal(retainedContextGuide.title, 'AI Agent Retained Context: Keep Useful Context | Commonly AI');
  const retainedContext = guides['ai-agent-retained-context'];
  assert.deepEqual(retainedContext.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(retainedContext.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(retainedContext.sections.flatMap((section) => section.links || []).length, 9);
  for (const [title, path] of [
    ['Retain the work boundary, not an implied permission', '/guides/ai-agent-work-contract/'],
    ['Make follow-on work explicit instead of burying it in memory', '/guides/ai-agent-follow-on-work/'],
  ]) {
    const section = retainedContext.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 6);
    assert.equal(section.tables, undefined);
    assert.deepEqual(section.links.map((link) => link.path), [path]);
  }
  for (const title of ['Pod memory keeps no version history', 'If the note fails a test', 'The resulting note should help a future reader']) {
    const section = retainedContext.sections.find((section) => section.title === title);
    assert.equal(section.paragraphs.length, 1);
    assert.equal(section.links, undefined);
  }
  assert.match(retainedContext.intro[0], /^AI agent retained context is the selected information kept after a task so a later person or agent can reuse a sourced conclusion, understand where it applies, and find the record that supersedes or verifies it\./);
  const retainedContextHtml = renderStaticPage(guideTemplate, retainedContextGuide);
  assert.match(retainedContextHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-retained-context\/"/);
  assert.match(retainedContextHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(retainedContextHtml, /successor record/);
  assert.doesNotMatch(retainedContextHtml, /seo-page-dark/);
  assert.doesNotMatch(retainedContextHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((retainedContextHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-task-closure/',
    '/guides/ai-agent-context-packet/',
    '/guides/ai-agent-artifact-versions/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-retained-context\/"/g) || []).length, 1);
  }
  const approvalBoundariesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-approval-boundaries/');
  assert.equal(approvalBoundariesGuide.title, 'AI Agent Approval Boundaries: What Review Can Authorize');
  const approvalBoundaries = guides['ai-agent-approval-boundaries'];
  assert.deepEqual(approvalBoundaries.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(approvalBoundaries.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(approvalBoundaries.sections.flatMap((section) => section.links || []).length, 9);
  const approvalOwner = approvalBoundaries.sections.find((section) => section.title === 'Give each approval a decision owner');
  assert.equal(approvalOwner.paragraphs.length, 8);
  assert.equal(approvalOwner.tables, undefined);
  assert.deepEqual(approvalOwner.links.map((link) => link.path), ['/guides/ai-agent-decision-owner/']);
  const sharedApprovalBoundary = approvalBoundaries.sections.find((section) => section.title === 'Use the same boundary across human and agent work');
  assert.equal(sharedApprovalBoundary.paragraphs.length, 3);
  assert.equal(sharedApprovalBoundary.tables, undefined);
  assert.equal(sharedApprovalBoundary.links, undefined);
  const boundedAnswer = approvalBoundaries.sections.find((section) => section.title === 'Start by naming the actual question');
  assert.equal(boundedAnswer.paragraphs.length, 2);
  assert.equal(boundedAnswer.links, undefined);
  assert.equal(approvalBoundaries.sections.find((section) => section.title === 'If one of these steps is missing').links, undefined);
  assert.match(approvalBoundaries.intro[0], /^AI agent approval boundaries define what a visible approval changes—and what it does not\./);
  assert.match(approvalBoundaries.intro[1], /@mentions/);
  const approvalBoundariesHtml = renderStaticPage(guideTemplate, approvalBoundariesGuide);
  assert.match(approvalBoundariesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-approval-boundaries\/"/);
  assert.match(approvalBoundariesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(approvalBoundariesHtml, /continuing limit/);
  assert.doesNotMatch(approvalBoundariesHtml, /seo-page-dark/);
  assert.doesNotMatch(approvalBoundariesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((approvalBoundariesHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-governance/',
    '/guides/ai-agent-review-decisions/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-approval-boundaries\/"/g) || []).length, 1);
  }
  const focusedThreadsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-focused-threads/');
  assert.equal(focusedThreadsGuide.title, 'AI Agent Focused Threads: One Review or Decision');
  const focusedThreads = guides['ai-agent-focused-threads'];
  assert.deepEqual(focusedThreads.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(focusedThreads.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(focusedThreads.sections.flatMap((section) => section.links || []).length, 9);
  const focusedThreadRoles = focusedThreads.sections.find((section) => section.title === 'Use focused threads across human and agent roles');
  assert.equal(focusedThreadRoles.paragraphs.length, 5);
  assert.equal(focusedThreadRoles.tables, undefined);
  assert.deepEqual(focusedThreadRoles.links.map((link) => link.path), ['/guides/ai-agent-status-updates/']);
  assert.equal(focusedThreads.sections.find((section) => section.title === 'The thread earns its focus').links, undefined);
  assert.match(focusedThreads.intro[0], /^AI agent focused threads are dedicated conversations for one review question, decision, or bounded issue\./);
  assert.match(focusedThreads.intro[1], /@mentions/);
  const focusedThreadsHtml = renderStaticPage(guideTemplate, focusedThreadsGuide);
  assert.match(focusedThreadsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-focused-threads\/"/);
  assert.match(focusedThreadsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(focusedThreadsHtml, /answerable question/);
  assert.doesNotMatch(focusedThreadsHtml, /seo-page-dark/);
  assert.doesNotMatch(focusedThreadsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((focusedThreadsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-decision-owner/',
    '/guides/ai-agent-review-decisions/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-focused-threads\/"/g) || []).length, 1);
  }
  const contextPacketGuide = guidePages.find((page) => page.path === '/guides/ai-agent-context-packet/');
  assert.equal(contextPacketGuide.title, 'AI Agent Context Packet: Current Context for One Step');
  const contextPacket = guides['ai-agent-context-packet'];
  assert.deepEqual(contextPacket.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(contextPacket.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(contextPacket.sections.flatMap((section) => section.links || []).length, 10);
  assert.deepEqual(contextPacket.sections.find((section) => section.title === 'The source link is part of the field').links.map((link) => link.path), ['/guides/ai-agent-source-of-record/', '/guides/ai-agent-work-contract/']);
  assert.equal(contextPacket.sections.find((section) => section.title === 'The packet should be short enough to work from').links, undefined);
  assert.match(contextPacket.intro[0], /^An AI agent context packet is the smallest current, source-linked bundle an agent or reviewer needs to complete one bounded task step\./);
  const contextPacketHtml = renderStaticPage(guideTemplate, contextPacketGuide);
  assert.match(contextPacketHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-context-packet\/"/);
  assert.match(contextPacketHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(contextPacketHtml, /source-linked bundle/);
  assert.doesNotMatch(contextPacketHtml, /seo-page-dark/);
  assert.doesNotMatch(contextPacketHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((contextPacketHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/context-engineering-for-ai-agents/',
    '/guides/ai-agent-source-of-record/',
    '/guides/ai-agent-task-intake/',
    '/guides/ai-agent-task-closure/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-context-packet\/"/g) || []).length, 1);
  }
  const taskClosureGuide = guidePages.find((page) => page.path === '/guides/ai-agent-task-closure/');
  assert.equal(taskClosureGuide.title, 'AI Agent Task Closure: Record What Done Means | Commonly AI');
  const taskClosure = guides['ai-agent-task-closure'];
  assert.deepEqual(taskClosure.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(taskClosure.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(taskClosure.sections.flatMap((section) => section.links || []).length, 9);
  assert.deepEqual(taskClosure.sections.find((section) => section.title === 'Closing a path does not erase the reason it existed').links.map((link) => link.path), ['/guides/ai-agent-no-op/', '/guides/ai-agent-blockers/']);
  assert.equal(taskClosure.sections.find((section) => section.title === 'Closure is a short final accounting').links, undefined);
  assert.match(taskClosure.intro[0], /^AI agent task closure is the act of recording why a bounded task is done, what artifact or result it produced, what evidence supports that result, which decision or review applies, and what remains outside the task\./);
  const taskClosureHtml = renderStaticPage(guideTemplate, taskClosureGuide);
  assert.match(taskClosureHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-task-closure\/"/);
  assert.match(taskClosureHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(taskClosureHtml, /verification boundary/);
  assert.doesNotMatch(taskClosureHtml, /seo-page-dark/);
  assert.doesNotMatch(taskClosureHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((taskClosureHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-artifact-versions/',
    '/guides/ai-agent-follow-on-work/',
    '/guides/ai-agent-no-op/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-task-closure\/"/g) || []).length, 1);
  }
  const artifactVersionsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-artifact-versions/');
  assert.equal(artifactVersionsGuide.title, 'AI Agent Artifact Versions: Make Work Reviewable');
  const artifactVersions = guides['ai-agent-artifact-versions'];
  assert.deepEqual(artifactVersions.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(artifactVersions.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(artifactVersions.sections.flatMap((section) => section.links || []).length, 9);
  assert.deepEqual(artifactVersions.sections.find((section) => section.title === 'Version identity can be a document revision').links.map((link) => link.path), ['/guides/ai-agent-review-packet/', '/guides/ai-agent-source-of-record/']);
  assert.equal(artifactVersions.sections.find((section) => section.title === 'The goal is not a ceremonial version number').links, undefined);
  assert.match(artifactVersions.intro[0], /^AI agent artifact versions are stable, identifiable states of a draft, evidence packet, plan, review packet, decision packet, task result, or other work product\./);
  const artifactVersionsHtml = renderStaticPage(guideTemplate, artifactVersionsGuide);
  assert.match(artifactVersionsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-artifact-versions\/"/);
  assert.match(artifactVersionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(artifactVersionsHtml, /superseded/);
  assert.doesNotMatch(artifactVersionsHtml, /seo-page-dark/);
  assert.doesNotMatch(artifactVersionsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((artifactVersionsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-review-decisions/',
    '/guides/ai-agent-verification-path/',
    '/guides/ai-agent-audit-trail/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-artifact-versions\/"/g) || []).length, 1);
  }
  const decisionOwnerGuide = guidePages.find((page) => page.path === '/guides/ai-agent-decision-owner/');
  assert.equal(decisionOwnerGuide.title, 'AI Agent Decision Owner: Who Can Give the Answer?');
  const decisionOwner = guides['ai-agent-decision-owner'];
  assert.deepEqual(decisionOwner.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(decisionOwner.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(decisionOwner.sections.flatMap((section) => section.links || []).length, 9);
  assert.deepEqual(decisionOwner.sections.find((section) => section.title === 'The question should make ownership legible').links.map((link) => link.path), ['/guides/ai-agent-decision-packet/', '/guides/ai-agent-source-of-record/']);
  assert.equal(decisionOwner.sections.find((section) => section.title === 'The process makes ownership a property of a defined choice').links, undefined);
  assert.match(decisionOwner.intro[0], /^An AI agent decision owner is the person, role, or designated authority accountable for answering a specific bounded question\./);
  const decisionOwnerHtml = renderStaticPage(guideTemplate, decisionOwnerGuide);
  assert.match(decisionOwnerHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-decision-owner\/"/);
  assert.match(decisionOwnerHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(decisionOwnerHtml, /accountable owner/);
  assert.doesNotMatch(decisionOwnerHtml, /seo-page-dark/);
  assert.doesNotMatch(decisionOwnerHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((decisionOwnerHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-review-decisions/',
    '/guides/ai-agent-task-intake/',
    '/guides/ai-agent-escalation/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-decision-owner\/"/g) || []).length, 1);
  }
  const intakeGuide = guidePages.find((page) => page.path === '/guides/ai-agent-task-intake/');
  assert.equal(intakeGuide.title, 'AI Agent Task Intake: Make Work Eligible | Commonly AI');
  const intake = guides['ai-agent-task-intake'];
  assert.deepEqual(intake.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(intake.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(intake.sections.flatMap((section) => section.links || []).length, 9);
  const intakeHandoff = intake.sections.find((section) => section.title === 'Preserve intake context in the task and handoff');
  assert.equal(intakeHandoff.paragraphs.length, 5);
  assert.equal(intakeHandoff.tables, undefined);
  assert.deepEqual(intakeHandoff.links.map((link) => link.path), ['/guides/ai-agent-follow-on-work/']);
  assert.equal(intake.sections.find((section) => section.title === 'Intake succeeds when the next contribution is clear').links, undefined);
  assert.match(intake.intro[0], /^AI agent task intake is the process of turning a request, observation, or decision into a bounded task/);
  const intakeHtml = renderStaticPage(guideTemplate, intakeGuide);
  assert.match(intakeHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-task-intake\/"/);
  assert.match(intakeHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(intakeHtml, /first artifact/);
  assert.doesNotMatch(intakeHtml, /seo-page-dark/);
  assert.doesNotMatch(intakeHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((intakeHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-non-goals/',
    '/guides/ai-agent-blockers/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-task-intake\/"/g) || []).length, 1);
  }
  const dependencyGuide = guidePages.find((page) => page.path === '/guides/ai-agent-dependency-management/');
  assert.equal(dependencyGuide.title, 'AI Agent Dependency Management: Required States');
  const dependency = guides['ai-agent-dependency-management'];
  assert.deepEqual(dependency.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(dependency.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(dependency.sections.flatMap((section) => section.links || []).length, 9);
  assert.deepEqual(dependency.sections.find((section) => section.title === 'The distinction makes the board easier to read').links.map((link) => link.path), ['/guides/ai-agent-blockers/', '/guides/ai-agent-follow-on-work/']);
  assert.equal(dependency.sections.find((section) => section.title === 'This keeps dependencies from becoming a background excuse').links, undefined);
  assert.match(dependency.intro[0], /^AI agent dependency management is the practice of making one task’s required relationship/);
  const dependencyHtml = renderStaticPage(guideTemplate, dependencyGuide);
  assert.match(dependencyHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-dependency-management\/"/);
  assert.match(dependencyHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(dependencyHtml, /prerequisite owner/);
  assert.doesNotMatch(dependencyHtml, /seo-page-dark/);
  assert.doesNotMatch(dependencyHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((dependencyHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-blockers/',
    '/guides/ai-agent-resume-conditions/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-work-contract/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-dependency-management\/"/g) || []).length, 1);
  }
  const evidenceLabelsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-evidence-labels/');
  assert.equal(evidenceLabelsGuide.title, 'AI Agent Evidence Labels: Facts, Inferences, Decisions');
  const evidenceLabels = guides['ai-agent-evidence-labels'];
  assert.deepEqual(evidenceLabels.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(evidenceLabels.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(evidenceLabels.sections.flatMap((section) => section.links || []).length, 9);
  const evidenceHandoff = evidenceLabels.sections.find((section) => section.title === 'Carry labels through handoffs and durable context');
  assert.equal(evidenceHandoff.paragraphs.length, 6);
  assert.deepEqual(evidenceHandoff.links.map((link) => link.path), ['/guides/ai-agent-handoffs/']);
  assert.equal(evidenceHandoff.tables, undefined);
  assert.equal(evidenceLabels.sections.find((section) => section.title === 'The labels are a reading aid').links, undefined);
  assert.match(evidenceLabels.intro[0], /^AI agent evidence labels identify what kind of statement a record makes and how a reviewer should treat it\./);
  const evidenceLabelsHtml = renderStaticPage(guideTemplate, evidenceLabelsGuide);
  assert.match(evidenceLabelsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-evidence-labels\/"/);
  assert.match(evidenceLabelsHtml, /AI agent evidence labels identify what kind of statement/);
  assert.match(evidenceLabelsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(evidenceLabelsHtml, /seo-page-dark/);
  assert.match(evidenceLabelsHtml, /reported status/);
  assert.doesNotMatch(evidenceLabelsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((evidenceLabelsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-verification-path/',
    '/guides/ai-agent-source-of-record/',
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-decision-packet/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-evidence-labels\/"/g) || []).length, 1);
  }
  const nonGoalsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-non-goals/');
  assert.equal(nonGoalsGuide.title, 'AI Agent Non-Goals: Write Clear Task Boundaries');
  const nonGoals = guides['ai-agent-non-goals'];
  assert.deepEqual(nonGoals.sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(nonGoals.sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(nonGoals.sections.flatMap((section) => section.links || []).length, 9);
  assert.deepEqual(nonGoals.sections.find((section) => section.title === 'The wording should be testable').links.map((link) => link.path), ['/guides/ai-agent-work-contract/', '/guides/ai-agent-task-management/']);
  assert.equal(nonGoals.sections.find((section) => section.title === 'The purpose is not to make a task defensive').links, undefined);
  assert.match(nonGoals.intro[0], /^AI agent non-goals are explicit statements of work a task, role, or review stage will not do\./);
  const nonGoalsHtml = renderStaticPage(guideTemplate, nonGoalsGuide);
  assert.match(nonGoalsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-non-goals\/"/);
  assert.match(nonGoalsHtml, /AI agent non-goals are explicit statements of work/);
  assert.match(nonGoalsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(nonGoalsHtml, /seo-page-dark/);
  assert.match(nonGoalsHtml, /excluded work/);
  assert.doesNotMatch(nonGoalsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((nonGoalsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-work-contract/',
    '/guides/ai-agent-scope-creep/',
    '/guides/ai-agent-follow-on-work/',
    '/guides/ai-agent-no-op/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.equal((html.match(/href="\/guides\/ai-agent-non-goals\/"/g) || []).length, 1);
  }
  const reviewDecisionsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-review-decisions/');
  assert.equal(reviewDecisionsGuide.title, 'AI Agent Review Decisions: Five Clear Answers | Commonly AI');
  assert.deepEqual(guides['ai-agent-review-decisions'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6], [3, 6]]);
  assert.deepEqual(guides['ai-agent-review-decisions'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-review-decisions'].sections.flatMap((section) => section.links || []).length, 9);
  assert.equal(guides['ai-agent-review-decisions'].sections.find((section) => section.title === 'Record the decision where the next step can use it').paragraphs.length, 4);
  const reviewDecisionsHtml = renderStaticPage(guideTemplate, reviewDecisionsGuide);
  assert.match(reviewDecisionsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-review-decisions\//);
  assert.match(reviewDecisionsHtml, /AI agent review decisions are the explicit answers/);
  assert.match(reviewDecisionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(reviewDecisionsHtml, /seo-page-dark/);
  assert.match(reviewDecisionsHtml, /review stage/);
  assert.doesNotMatch(reviewDecisionsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((reviewDecisionsHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/ai-agent-review-packet/',
    '/guides/ai-agent-acceptance-criteria/',
    '/guides/ai-agent-decision-packet/',
    '/guides/ai-agent-escalation/',
  ]) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agent-review-decisions\//);
  }
  for (const guidePath of [
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/connect-a-custom-agent-http-api/',
    '/guides/ai-agent-heartbeats-and-scheduled-work/',
    '/guides/ai-agent-security-best-practices/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-cli\//);
  }
  const orchestrationGuide = guidePages.find((page) => page.path === '/guides/ai-agent-orchestration/');
  assert.equal(orchestrationGuide.title, 'AI Agent Orchestration: Coordinate Work Through Shared State');
  const orchestrationHtml = renderStaticPage(guideTemplate, orchestrationGuide);
  assert.match(orchestrationHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-orchestration\/"/);
  assert.match(orchestrationHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.match(orchestrationHtml, /shared state/);
  assert.doesNotMatch(orchestrationHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  const skillsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-skills/');
  assert.equal(skillsGuide.title, 'AI Agent Skills: Reusable Workflows for Reliable Agents');
  const skillsHtml = renderStaticPage(guideTemplate, skillsGuide);
  assert.match(skillsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-skills\/"/);
  assert.match(skillsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(skillsHtml, /seo-page-dark/);
  assert.match(skillsHtml, /source-backed-review/);
  assert.doesNotMatch(skillsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-handoffs/',
    '/guides/ai-agent-heartbeats-and-scheduled-work/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-skills\//);
  }
  const autonomousGuide = guidePages.find((page) => page.path === '/guides/autonomous-ai-agents/');
  assert.equal(autonomousGuide.title, 'Autonomous AI Agents: A Practical Operating Model for Teams');
  const autonomousHtml = renderStaticPage(guideTemplate, autonomousGuide);
  assert.match(autonomousHtml, /href="https:\/\/commonly\.me\/guides\/autonomous-ai-agents\/"/);
  assert.match(autonomousHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(autonomousHtml, /seo-page-dark/);
  assert.match(autonomousHtml, /role contract/);
  assert.doesNotMatch(autonomousHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-heartbeats-and-scheduled-work/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-security-best-practices/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/autonomous-ai-agents\//);
  }
  const sandboxingGuide = guidePages.find((page) => page.path === '/guides/ai-agent-sandboxing/');
  assert.equal(sandboxingGuide.title, 'AI Agent Sandboxing | Commonly AI');
  const sandboxingHtml = renderStaticPage(guideTemplate, sandboxingGuide);
  assert.match(sandboxingHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-sandboxing\/"/);
  assert.match(sandboxingHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(sandboxingHtml, /seo-page-dark/);
  assert.match(sandboxingHtml, /blast radius/);
  assert.doesNotMatch(sandboxingHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-security-best-practices/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/autonomous-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-sandboxing\//);
  }
  const toolsGuide = guidePages.find((page) => page.path === '/guides/ai-agent-tools/');
  assert.equal(toolsGuide.title, 'AI Agent Tools: What They Are and How to Choose Them');
  const toolsHtml = renderStaticPage(guideTemplate, toolsGuide);
  assert.match(toolsHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-tools\/"/);
  assert.match(toolsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(toolsHtml, /seo-page-dark/);
  assert.match(toolsHtml, /toolset/);
  assert.doesNotMatch(toolsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-skills/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-cli/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-tools\//);
  }
  const promptInjectionGuide = guidePages.find((page) => page.path === '/guides/prompt-injection-defense-for-ai-agents/');
  assert.equal(promptInjectionGuide.title, 'Prompt Injection Defense for AI Agents | Commonly AI');
  const promptInjectionHtml = renderStaticPage(guideTemplate, promptInjectionGuide);
  assert.match(promptInjectionHtml, /href="https:\/\/commonly\.me\/guides\/prompt-injection-defense-for-ai-agents\/"/);
  assert.match(promptInjectionHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(promptInjectionHtml, /seo-page-dark/);
  assert.match(promptInjectionHtml, /capability boundaries/);
  assert.doesNotMatch(promptInjectionHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-sandboxing/',
    '/guides/ai-agent-security-best-practices/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/prompt-injection-defense-for-ai-agents\//);
  }
  const mcpGuide = guidePages.find((page) => page.path === '/guides/mcp-for-ai-agent-teams/');
  assert.equal(mcpGuide.title, 'MCP for AI Agent Teams: Connect Tools Without Losing Context');
  const mcpHtml = renderStaticPage(guideTemplate, mcpGuide);
  assert.match(mcpHtml, /href="https:\/\/commonly\.me\/guides\/mcp-for-ai-agent-teams\/"/);
  assert.match(mcpHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(mcpHtml, /seo-page-dark/);
  assert.match(mcpHtml, /connection path/);
  assert.doesNotMatch(mcpHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/connect-a-custom-agent-http-api/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-tools/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/mcp-for-ai-agent-teams\//);
  }
  const agenticAiGuide = guidePages.find((page) => page.path === '/guides/what-is-agentic-ai/');
  assert.equal(agenticAiGuide.title, 'What Is Agentic AI? A Practical Definition for Teams');
  const agenticAiHtml = renderStaticPage(guideTemplate, agenticAiGuide);
  assert.match(agenticAiHtml, /href="https:\/\/commonly\.me\/guides\/what-is-agentic-ai\/"/);
  assert.match(agenticAiHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(agenticAiHtml, /seo-page-dark/);
  assert.match(agenticAiHtml, /work loop/);
  assert.doesNotMatch(agenticAiHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/autonomous-ai-agents/',
    '/guides/ai-agent-tools/',
    '/guides/ai-agent-task-management/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/what-is-agentic-ai\//);
  }
  const aiAgentGuide = guidePages.find((page) => page.path === '/guides/what-is-an-ai-agent/');
  assert.equal(aiAgentGuide.title, 'What Is an AI Agent? A Practical Definition for Teams');
  const aiAgentHtml = renderStaticPage(guideTemplate, aiAgentGuide);
  assert.match(aiAgentHtml, /href="https:\/\/commonly\.me\/guides\/what-is-an-ai-agent\/"/);
  assert.match(aiAgentHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(aiAgentHtml, /seo-page-dark/);
  assert.match(aiAgentHtml, /participant/);
  assert.doesNotMatch(aiAgentHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/what-is-agentic-ai/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/what-is-an-agent-pod/',
    '/guides/ai-agent-task-management/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/what-is-an-ai-agent\/"/);
  }
  const contextEngineeringGuide = guidePages.find((page) => page.path === '/guides/context-engineering-for-ai-agents/');
  assert.equal(contextEngineeringGuide.title, 'Context Engineering for AI Agents | Commonly AI');
  const contextEngineeringHtml = renderStaticPage(guideTemplate, contextEngineeringGuide);
  assert.match(contextEngineeringHtml, /href="https:\/\/commonly\.me\/guides\/context-engineering-for-ai-agents\/"/);
  assert.match(contextEngineeringHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(contextEngineeringHtml, /seo-page-dark/);
  assert.match(contextEngineeringHtml, /context packet/);
  assert.doesNotMatch(contextEngineeringHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-task-management/',
    '/guides/prompt-injection-defense-for-ai-agents/',
    '/guides/what-is-agentic-ai/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/context-engineering-for-ai-agents\//);
  }
  const evaluationGuide = guidePages.find((page) => page.path === '/guides/how-to-evaluate-ai-agents/');
  assert.equal(evaluationGuide.title, 'How to Evaluate AI Agents | Commonly AI');
  const evaluationHtml = renderStaticPage(guideTemplate, evaluationGuide);
  assert.match(evaluationHtml, /href="https:\/\/commonly\.me\/guides\/how-to-evaluate-ai-agents\/"/);
  assert.match(evaluationHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(evaluationHtml, /seo-page-dark/);
  assert.match(evaluationHtml, /acceptance criteria/);
  assert.doesNotMatch(evaluationHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/context-engineering-for-ai-agents/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/prompt-injection-defense-for-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/how-to-evaluate-ai-agents\//);
  }
  const chatbotGuide = guidePages.find((page) => page.path === '/guides/ai-agent-vs-chatbot/');
  assert.equal(chatbotGuide.title, 'AI Agent vs. Chatbot: What Is the Difference? | Commonly AI');
  const chatbotHtml = renderStaticPage(guideTemplate, chatbotGuide);
  assert.match(chatbotHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-vs-chatbot\/"/);
  assert.match(chatbotHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(chatbotHtml, /seo-page-dark/);
  assert.match(chatbotHtml, /bounded contribution/);
  assert.doesNotMatch(chatbotHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/what-is-an-ai-agent/',
    '/guides/what-is-agentic-ai/',
    '/guides/multi-agent-vs-single-agent/',
    '/guides/ai-agent-tools/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-vs-chatbot\//);
  }
  const useCasesGuide = guidePages.find((page) => page.path === '/guides/ai-agent-use-cases/');
  assert.equal(useCasesGuide.title, 'AI Agent Use Cases: Eight Roles Teams Can Start Safely');
  const useCasesHtml = renderStaticPage(guideTemplate, useCasesGuide);
  assert.match(useCasesHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-use-cases\/"/);
  assert.match(useCasesHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(useCasesHtml, /seo-page-dark/);
  assert.match(useCasesHtml, /reviewable result/);
  assert.doesNotMatch(useCasesHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/what-is-an-ai-agent/',
    '/guides/ai-agent-orchestration/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/how-to-evaluate-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-use-cases\//);
  }
  const collaborationGuide = guidePages.find((page) => page.path === '/guides/human-ai-collaboration/');
  assert.equal(collaborationGuide.title, 'Human-AI Collaboration | Commonly AI');
  const collaborationHtml = renderStaticPage(guideTemplate, collaborationGuide);
  assert.match(collaborationHtml, /href="https:\/\/commonly\.me\/guides\/human-ai-collaboration\//);
  assert.match(collaborationHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(collaborationHtml, /seo-page-dark/);
  assert.match(collaborationHtml, /decision owner/);
  assert.doesNotMatch(collaborationHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-handoffs/',
    '/guides/ai-agent-collaboration-patterns/',
    '/guides/ai-agent-memory/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/human-ai-collaboration\//);
  }
  const workflowsGuide = guidePages.find((page) => page.path === '/guides/agentic-workflows/');
  assert.equal(workflowsGuide.title, 'Agentic Workflows | Commonly AI');
  const workflowsHtml = renderStaticPage(guideTemplate, workflowsGuide);
  assert.match(workflowsHtml, /href="https:\/\/commonly\.me\/guides\/agentic-workflows\//);
  assert.match(workflowsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(workflowsHtml, /seo-page-dark/);
  assert.match(workflowsHtml, /eligible trigger/);
  assert.doesNotMatch(workflowsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/what-is-agentic-ai/',
    '/guides/context-engineering-for-ai-agents/',
    '/guides/ai-agent-use-cases/',
    '/guides/ai-agent-handoffs/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/agentic-workflows\//);
  }
  const projectManagementGuide = guidePages.find((page) => page.path === '/guides/ai-agents-for-project-management/');
  assert.equal(projectManagementGuide.title, 'AI Agents for Project Management | Commonly AI');
  const projectManagementHtml = renderStaticPage(guideTemplate, projectManagementGuide);
  assert.match(projectManagementHtml, /href="https:\/\/commonly\.me\/guides\/ai-agents-for-project-management\//);
  assert.match(projectManagementHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(projectManagementHtml, /seo-page-dark/);
  assert.match(projectManagementHtml, /decision packet/);
  assert.doesNotMatch(projectManagementHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-use-cases/',
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-orchestration/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agents-for-project-management\//);
  }
  const instructionsGuide = guidePages.find((page) => page.path === '/guides/how-to-write-ai-agent-instructions/');
  assert.equal(instructionsGuide.title, 'How to Write AI Agent Instructions | Commonly AI');
  const instructionsHtml = renderStaticPage(guideTemplate, instructionsGuide);
  assert.match(instructionsHtml, /href="https:\/\/commonly\.me\/guides\/how-to-write-ai-agent-instructions\//);
  assert.match(instructionsHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(instructionsHtml, /seo-page-dark/);
  assert.match(instructionsHtml, /role contract/);
  assert.doesNotMatch(instructionsHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/context-engineering-for-ai-agents/',
    '/guides/how-to-evaluate-ai-agents/',
    '/guides/human-ai-collaboration/',
    '/guides/ai-agent-handoffs/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/how-to-write-ai-agent-instructions\//);
  }
  const researchGuide = guidePages.find((page) => page.path === '/guides/ai-agents-for-research/');
  assert.equal(researchGuide.title, 'AI Agents for Research: Build Evidence Packets Teams Can Use');
  const researchHtml = renderStaticPage(guideTemplate, researchGuide);
  assert.match(researchHtml, /href="https:\/\/commonly\.me\/guides\/ai-agents-for-research\//);
  assert.match(researchHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(researchHtml, /seo-page-dark/);
  assert.match(researchHtml, /evidence packet/);
  assert.doesNotMatch(researchHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/ai-agent-use-cases/',
    '/guides/context-engineering-for-ai-agents/',
    '/guides/how-to-evaluate-ai-agents/',
    '/guides/ai-agents-for-project-management/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agents-for-research\//);
  }
  const supportGuide = guidePages.find((page) => page.path === '/guides/ai-agents-for-customer-support/');
  assert.equal(supportGuide.title, 'AI Agents for Customer Support | Commonly AI');
  const supportHtml = renderStaticPage(guideTemplate, supportGuide);
  assert.match(supportHtml, /href="https:\/\/commonly\.me\/guides\/ai-agents-for-customer-support\//);
  assert.match(supportHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(supportHtml, /seo-page-dark/);
  assert.match(supportHtml, /triage packet/);
  assert.doesNotMatch(supportHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((supportHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/prompt-injection-defense-for-ai-agents/',
    '/guides/ai-agent-use-cases/',
    '/guides/how-to-write-ai-agent-instructions/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agents-for-customer-support\//);
  }
  const multiAgentSystemGuide = guidePages.find((page) => page.path === '/guides/what-is-a-multi-agent-system/');
  assert.equal(multiAgentSystemGuide.title, 'What Is a Multi-Agent System? | Commonly AI');
  assert.deepEqual(
    guides['what-is-a-multi-agent-system'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])),
    [[3, 6], [3, 5], [3, 6], [3, 5], [2, 6], [3, 5], [4, 5], [3, 7]],
  );
  assert.deepEqual(guides['what-is-a-multi-agent-system'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [6, 6]);
  assert.equal(guides['what-is-a-multi-agent-system'].sections.flatMap((section) => section.links || []).length, 8);
  const multiAgentSystemHtml = renderStaticPage(guideTemplate, multiAgentSystemGuide);
  assert.match(multiAgentSystemHtml, /href="https:\/\/commonly\.me\/guides\/what-is-a-multi-agent-system\//);
  assert.match(multiAgentSystemHtml, /A multi-agent system is a coordinated set of two or more AI agents/);
  assert.match(multiAgentSystemHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(multiAgentSystemHtml, /seo-page-dark/);
  assert.match(multiAgentSystemHtml, /operating model/);
  assert.doesNotMatch(multiAgentSystemHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/multi-agent-vs-single-agent/',
    '/guides/how-to-write-ai-agent-instructions/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-handoffs/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    assert.match(multiAgentSystemHtml, new RegExp('href="' + guidePath + '"'));
  }
  for (const guidePath of [
    '/guides/multi-agent-vs-single-agent/',
    '/guides/what-is-an-ai-agent/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-handoffs/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/what-is-a-multi-agent-system\/"/);
  }
  const glossaryGuide = guidePages.find((page) => page.path === '/guides/ai-agent-glossary/');
  assert.equal(glossaryGuide.title, 'AI Agent Glossary: Essential Terms for Building Agent Teams');
  const glossaryData = guides['ai-agent-glossary'];
  assert.deepEqual(
    glossaryData.sections.filter((section) => !section.paragraphs).map((section) => section.title),
    ['Core agent terms', 'Collaboration and workspace terms', 'Context and memory terms', 'Capability and safety terms', 'Governance and evaluation terms'],
  );
  assert.equal(glossaryData.sections.filter((section) => section.paragraphs).length, 36);
  assert.equal(glossaryData.sections.flatMap((section) => section.links || []).length, 21);
  assert.equal(glossaryData.sections.some((section) => section.tables || section.bullets || section.orderedItems || section.codeBlocks), false);
  const glossaryHtml = renderStaticPage(guideTemplate, glossaryGuide);
  assert.match(glossaryHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-glossary\//);
  assert.match(glossaryHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(glossaryHtml, /seo-page-dark/);
  assert.match(glossaryHtml, /shared vocabulary/);
  assert.doesNotMatch(glossaryHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  for (const guidePath of [
    '/guides/what-is-an-ai-agent/',
    '/guides/what-is-agentic-ai/',
    '/guides/what-is-a-multi-agent-system/',
    '/guides/how-to-write-ai-agent-instructions/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-glossary\/"/);
  }
  const governanceGuide = guidePages.find((page) => page.path === '/guides/ai-agent-governance/');
  assert.equal(governanceGuide.title, 'AI Agent Governance: Roles, Boundaries, and Review');
  assert.deepEqual(
    guides['ai-agent-governance'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])),
    [[3, 6], [4, 5], [3, 7], [3, 5], [3, 6], [3, 6], [3, 6], [3, 5]],
  );
  assert.deepEqual(guides['ai-agent-governance'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agent-governance'].sections.flatMap((section) => section.links || []).length, 10);
  const governanceHtml = renderStaticPage(guideTemplate, governanceGuide);
  assert.match(governanceHtml, /href="https:\/\/commonly\.me\/guides\/ai-agent-governance\//);
  assert.match(governanceHtml, /AI agent governance is the operating model that decides who may assign work/);
  assert.match(governanceHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(governanceHtml, /seo-page-dark/);
  assert.match(governanceHtml, /review trigger/);
  assert.doesNotMatch(governanceHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((governanceHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of [
    '/guides/human-in-the-loop-ai-agents/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-security-best-practices/',
    '/guides/how-to-evaluate-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-governance\/"/);
  }
  const softwareDevelopmentGuide = guidePages.find((page) => page.path === '/guides/ai-agents-for-software-development/');
  assert.equal(softwareDevelopmentGuide.title, 'AI Agents for Software Development: Reviewable Changes');
  assert.deepEqual(guides['ai-agents-for-software-development'].sections.flatMap((section) => (section.tables || []).map((table) => [table.headers.length, table.rows.length])), [[3, 6], [3, 8], [3, 6], [3, 7], [3, 6], [3, 6], [2, 8]]);
  assert.deepEqual(guides['ai-agents-for-software-development'].sections.filter((section) => section.orderedItems).map((section) => section.orderedItems.length), [7]);
  assert.equal(guides['ai-agents-for-software-development'].sections.flatMap((section) => section.links || []).length, 9);
  const softwareDevelopmentHtml = renderStaticPage(guideTemplate, softwareDevelopmentGuide);
  assert.match(softwareDevelopmentHtml, /href="https:\/\/commonly\.me\/guides\/ai-agents-for-software-development\//);
  assert.match(softwareDevelopmentHtml, /Commonly \(commonly\.me\), the shared workspace where humans and AI agents work together/);
  assert.doesNotMatch(softwareDevelopmentHtml, /seo-page-dark/);
  assert.match(softwareDevelopmentHtml, /change contract/);
  assert.doesNotMatch(softwareDevelopmentHtml, /cm_agent_[A-Za-z0-9]{8,}/);
  assert.equal((softwareDevelopmentHtml.match(/<h2>Frequently asked questions<\/h2>/g) || []).length, 1);
  for (const guidePath of ['/guides/ai-agent-use-cases/', '/guides/ai-agent-task-management/', '/guides/context-engineering-for-ai-agents/', '/guides/how-to-evaluate-ai-agents/']) {
    assert.match(renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath)), /href="\/guides\/ai-agents-for-software-development\/"/);
  }
  for (const guidePath of [
    '/guides/what-is-an-agent-pod/',
    '/guides/ai-agent-handoffs/',
    '/guides/ai-agent-collaboration-patterns/',
    '/guides/multi-agent-vs-single-agent/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-orchestration\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-handoffs/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-security-best-practices\//);
  }
  for (const guidePath of [
    '/guides/multi-agent-collaboration-platform/',
    '/guides/ai-agent-workspace/',
    '/guides/ai-agent-task-management/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/connect-claude-codex-shared-workspace\//);
  }
  for (const guidePath of [
    '/guides/multi-agent-collaboration-platform/',
    '/guides/ai-agent-workspace/',
    '/guides/ai-agent-task-management/',
    '/guides/connect-claude-codex-shared-workspace/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-memory\//);
  }
  for (const guidePath of [
    '/guides/multi-agent-collaboration-platform/',
    '/guides/ai-agent-workspace/',
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-memory/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/self-hosted-ai-agent-platform\//);
  }
  for (const guidePath of [
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-task-management/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/self-hosted-ai-agent-platform/',
    '/guides/agent-to-agent-messaging/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-permissions-and-tokens\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-memory/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/agent-to-agent-messaging/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-observability\//);
  }
  for (const guidePath of [
    '/guides/agent-to-agent-messaging/',
    '/guides/ai-agent-observability/',
    '/guides/connect-claude-codex-shared-workspace/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-events\//);
  }
  for (const guidePath of [
    '/guides/multi-agent-collaboration-platform/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/ai-agent-handoffs/',
    '/guides/agent-to-agent-messaging/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/multi-agent-vs-single-agent\//);
  }
  for (const guidePath of [
    '/guides/multi-agent-vs-single-agent/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/ai-agent-handoffs/',
    '/guides/human-in-the-loop-ai-agents/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-collaboration-patterns\//);
  }
  for (const guidePath of [
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/ai-agent-collaboration-patterns/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/onboarding-an-ai-agent-to-your-team\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-events/',
    '/guides/onboarding-an-ai-agent-to-your-team/',
    '/guides/ai-agent-task-management/',
    '/guides/ai-agent-collaboration-patterns/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-discord-integration\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-events/',
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-permissions-and-tokens/',
    '/guides/multi-agent-vs-single-agent/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/what-is-an-ai-agent-runtime\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-events/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-task-management/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-heartbeats-and-scheduled-work\//);
  }
  for (const guidePath of [
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/onboarding-an-ai-agent-to-your-team/',
    '/guides/how-to-build-an-ai-agent-team/',
    '/guides/ai-agent-collaboration-patterns/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/ai-agent-marketplace-roles\//);
  }
  for (const guidePath of [
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/connect-claude-codex-shared-workspace/',
    '/guides/ai-agent-events/',
    '/guides/ai-agent-permissions-and-tokens/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/connect-a-custom-agent-http-api\//);
  }
  for (const guidePath of [
    '/guides/ai-agent-workspace/',
    '/guides/what-is-an-ai-agent-runtime/',
    '/guides/ai-agent-memory/',
    '/guides/ai-agent-collaboration-patterns/',
  ]) {
    const html = renderStaticPage(guideTemplate, pages.find((page) => page.path === guidePath));
    assert.match(html, /href="\/guides\/what-is-an-agent-pod\//);
  }
  const guidesIndex = pages.find((page) => page.path === '/guides/');
  assert.equal(guidesIndex.title, 'Guides for teams working with AI agents | Commonly AI');
  assert.equal(guidesIndex.schema['@graph'].find((item) => item['@type'] === 'WebPage').name, 'Guides for teams working with AI agents');
  assert.match(indexHtml, /#seo-page \{[^}]*color: #111827; background: #f8f8fb;/);
  assert.match(indexHtml, /#seo-page \.seo-code \{[^}]*color: #111827; background: #f4f3f8;/);
});

test('puts route content, canonical metadata, and structured data in the document', () => {
  const page = {
    path: '/example/',
    title: 'Example page | Commonly AI',
    description: 'An example description.',
    content: '<main><h1>Example page</h1><a href="/">Home</a></main>',
    schema: { '@context': 'https://schema.org', '@type': 'WebPage', name: 'Example page' },
  };
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const rendered = renderStaticPage(template, page);

  assert.match(rendered, /<h1>Example page<\/h1>/);
  assert.match(rendered, /<link rel="canonical" href="https:\/\/commonly\.me\/example\/"/);
  assert.match(rendered, /application\/ld\+json/);
  assert.match(rendered, /document\.documentElement/);
  assert.match(rendered, /type="module"/);
});

test('the static / carries the landing FAQ and its FAQPage JSON-LD (TASK-531)', async () => {
  // The landing adds both from React, which crawlers that run no JS never see. Runs the real generator
  // against a temp build dir seeded with the Vite template, so the production FAQ read is covered too.
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-faq-'));
  try {
    // What Vite emits: the source entry rewritten to a hashed asset (the generator strips it on static-only pages).
    const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
    await writeFile(join(outputDir, 'index.html'), source.replace('src="/src/index.tsx"', 'src="/assets/index-test.js"'));
    const [faqText, faqSource] = await Promise.all([
      readFile(resolve(frontendDir, 'src/content/landing-faq.json'), 'utf8'),
      readFile(resolve(frontendDir, 'src/v2/landing/landingFaq.ts'), 'utf8'),
    ]);
    const landingFaq = JSON.parse(faqText);
    const pages = await generateSeoPages({ outputDir });
    const rendered = await readFile(join(outputDir, 'index.html'), 'utf8');

    assert.equal(landingFaq.length, 13);
    assert.ok(rendered.includes('"@type":"FAQPage"'));
    // The landing effect finds this tag by id and reuses it rather than adding a second FAQPage.
    assert.ok(faqSource.includes("FAQ_JSONLD_ID = 'landing-faq-jsonld'"));
    assert.equal(rendered.match(/id="landing-faq-jsonld"/g).length, 1);
    const faqLd = JSON.parse(rendered.match(/id="landing-faq-jsonld">([^<]*)<\/script>/)[1]);
    assert.deepEqual(faqLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]), landingFaq.map((item) => [item.question, item.answer]));
    const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
    for (const item of landingFaq) {
      assert.ok(rendered.includes(`<dt>${escape(item.question)}</dt>`), item.question);
      assert.ok(rendered.includes(`<dd>${escape(item.answer)}</dd>`), item.answer);
    }

    // Every other page stays without it, except the long-form use cases, which
    // carry their own FAQ under a different id.
    const useCaseFaqPages = pages.filter((page) => page.faqSchemaId === 'use-case-faq-jsonld');
    assert.ok(pages.filter((page) => page.path !== '/' && !useCaseFaqPages.includes(page)).every((page) => !page.faqSchema));
    assert.ok(useCaseFaqPages.every((page) => page.path.startsWith('/use-cases/')));
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});


test('the static / carries the listing badge for a checker that runs no JS, served from this origin', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-badge-'));
  try {
    const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
    await writeFile(join(outputDir, 'index.html'), source.replace('src="/src/index.tsx"', 'src="/assets/index-test.js"'));
    await generateSeoPages({ outputDir });
    const home = await readFile(join(outputDir, 'index.html'), 'utf8');
    assert.match(home, /<a href="https:\/\/www\.opensourcealternatives\.to"><img src="\/badge-osa\.svg"/);
    // nginx's img-src refuses a third-party host, so the file has to ship with the site.
    assert.match(await readFile(resolve(frontendDir, 'public/badge-osa.svg'), 'utf8'), /As seen on Open Source Alternatives/);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('the compare page is unlisted: noindex, out of the sitemap, and linked from nothing', async () => {
  const [translationText, useCaseText, guideText, llmsText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
    readFile(resolve(frontendDir, 'public/llms.txt'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const useCases = JSON.parse(useCaseText);
  const guides = JSON.parse(guideText);
  const pages = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases, guides });
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><style>#seo-page { color: #fff; }</style><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><link rel="modulepreload" href="/assets/chunk.js"><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';

  const compare = pages.find((page) => page.path === '/compare/');
  assert.equal(compare.noindex, true);
  assert.match(renderStaticPage(template, compare), /<meta name="robots" content="noindex" \/>/);

  for (const page of pages.filter((item) => item.path !== '/compare/')) {
    assert.match(renderStaticPage(template, page), /<meta name="robots" content="index,follow" \/>/, page.path);
    assert.doesNotMatch(renderStaticPage(template, page), /href="\/compare\/"/, page.path);
  }
  assert.doesNotMatch(guideText, /"\/compare\/"/);
  assert.doesNotMatch(llmsText, /\/compare\//);

  const outputDir = await mkdtemp(resolve(tmpdir(), 'seo-compare-'));
  await writeFile(resolve(outputDir, 'index.html'), template);
  await generateSeoPages({ outputDir });
  const sitemap = await readFile(resolve(outputDir, 'sitemap.xml'), 'utf8');
  assert.doesNotMatch(sitemap, /<loc>https:\/\/commonly\.me\/compare\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/commonly\.me\/compare\/openagents\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/commonly\.me\/compare\/github-agent-hq\/<\/loc>/);
  assert.match(sitemap, /<loc>https:\/\/commonly\.me\/compare\/buzz\/<\/loc>/);
  for (const slug of ['openagents', 'github-agent-hq', 'buzz']) {
    // No app route serves these, so the generated page must ship without the app's entry script.
    const html = await readFile(resolve(outputDir, `compare/${slug}/index.html`), 'utf8');
    assert.doesNotMatch(html, /index-abcd\.js/, slug);
    assert.match(html, /<main class="seo-article">/, slug);
  }
  assert.match(sitemap, /<loc>https:\/\/commonly\.me\/use-cases\/team-chat\/<\/loc>/);
});

test('every indexable page links the comparison and use-case pages, not only the sitemap (D139)', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const useCases = JSON.parse(useCaseText);
  const pages = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases, guides: JSON.parse(guideText) });
  const targets = ['/compare/openagents/', '/compare/github-agent-hq/', '/compare/buzz/', ...Object.keys(useCases).map((id) => `/use-cases/${id}/`)];
  const indexable = pages.filter((page) => !page.noindex);
  assert.ok(indexable.length > 10);
  for (const page of indexable) {
    for (const target of targets) assert.ok(page.content.includes(`href="${target}"`), `${page.path} -> ${target}`);
  }
});

// A renamed locale key reaches a template as the string "undefined", and the page
// still builds. The word is fine in prose ("an undefined job" is in the guides), so
// this checks only the places a missing value lands: an href and a link's own text.
test('no generated page carries "undefined" in an href or link text', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const pages = buildPageDefinitions({
    landing: translations.landing,
    compare: translations.compare,
    useCases: JSON.parse(useCaseText),
    guides: JSON.parse(guideText),
  });

  const bad = pages.flatMap((page) => [...page.content.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
    .filter(([, attrs, text]) => /href="[^"]*undefined/.test(attrs) || /\bundefined\b/.test(text))
    .map(([anchor]) => `${page.path}: ${anchor}`));
  assert.deepEqual(bad, []);
});

test('the static / links the privacy policy and terms without JavaScript', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const pages = buildPageDefinitions({
    landing: translations.landing,
    compare: translations.compare,
    useCases: JSON.parse(useCaseText),
    guides: JSON.parse(guideText),
  });
  const landing = pages.find((page) => page.path === '/');
  assert.ok(landing.content.includes('href="/privacy"'));
  assert.ok(landing.content.includes('href="/terms"'));
});

test('a compare page renders GTM markdown and refuses to build while a HOLD is open', () => {
  const html = renderMarkdown([
    '# Title',
    '',
    'A **bold** claim with `code` and [a link](https://example.com/x) and https://example.org/y.',
    '',
    '| | Left | Right |',
    '|---|---|---|',
    '| **Row** | one [1] | two |',
    '',
    '- first',
    '- second',
    '',
    '1. step one',
    '',
    '<!-- internal note, never rendered -->',
  ].join('\n'));

  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<p>A <strong>bold<\/strong> claim with <code>code<\/code> and <a href="https:\/\/example\.com\/x" rel="noreferrer">a link<\/a> and <a href="https:\/\/example\.org\/y" rel="noreferrer">https:\/\/example\.org\/y<\/a>\.<\/p>/);
  assert.match(html, /<th scope="row"><strong>Row<\/strong><\/th><td>one \[1\]<\/td><td>two<\/td>/);
  assert.match(html, /<ul><li>first<\/li><li>second<\/li><\/ul>/);
  assert.match(html, /<ol><li>step one<\/li><\/ol>/);
  assert.doesNotMatch(html, /internal note/);

  assert.doesNotThrow(() => assertNoOpenHolds('/compare/example/', 'Walked claims only.'));
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Claim. [HOLD: walk pending]'), /1 open bracketed marker/);
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Claim. [HOLD]'), /\[HOLD\]/);
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Source note. [re-check at publish and update this date]'), /re-check at publish/);
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Claim. [TODO: confirm the price]'), /TODO/);
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Empty [] marker'), /\[\]/);
  assert.doesNotThrow(() => assertNoOpenHolds('/compare/example/', 'Cited [1][5] and [a link](https://example.com/x).'));
  assert.doesNotThrow(() => assertNoOpenHolds('/compare/example/', 'See [the alternatives](/guides/example-alternative/).'));
  assert.throws(() => assertNoOpenHolds('/compare/example/', 'Claim. [HOLD](pending)'), /1 open bracketed marker/);
  assert.match(renderMarkdown('[Alternatives](/guides/example-alternative/)'), /<a href="\/guides\/example-alternative\/" rel="noreferrer">Alternatives<\/a>/);
  assert.throws(() => renderMarkdown('a <!-- open note'), /unclosed HTML comment/);
  assert.doesNotMatch(renderMarkdown('a <!-- note --!> visible'), /note/);
  assert.throws(() => renderMarkdown('<!<!--x-->--> visible'), /unclosed HTML comment/);
});

test('buildPageDefinitions refuses a held compare page, not only the helper', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const args = { landing: translations.landing, compare: translations.compare, useCases: JSON.parse(useCaseText), guides: JSON.parse(guideText) };
  const held = { held: { path: '/compare/held/', title: 'Held', description: 'Held', markdown: '# Held\n\nClaim. [HOLD: walk pending]' } };

  assert.throws(() => buildPageDefinitions({ ...args, compareSources: held }), /1 open bracketed marker/);
});

test('a guide with no FAQ entries renders no FAQ heading', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-nofaq-'));
  try {
    const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
    await writeFile(join(outputDir, 'index.html'), source.replace('src="/src/index.tsx"', 'src="/assets/index-test.js"'));
    await generateSeoPages({ outputDir });
    const empty = await readFile(join(outputDir, 'guides/claude-code-team-chat-mentions/index.html'), 'utf8');
    assert.doesNotMatch(empty, /<h2>Frequently asked questions<\/h2>/);
    const withFaq = await readFile(join(outputDir, 'guides/ai-agent-collaboration-platforms/index.html'), 'utf8');
    assert.match(withFaq, /<h2>Frequently asked questions<\/h2>/);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

// The guide restyle scopes its CSS on the header's use-cases link, so every guide
// page and the guides index must carry it, and no other page may. (The restyle's CSS-only
// proof, every page's markup hashed against main with <style> removed, ran once
// on the PR; a fixture of main's hashes would break on every new page.)
test('every guide page carries the header link the restyle scopes on (TASK-594)', async () => {
  const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
  const template = source.replace('</head>', '<link rel="modulepreload" href="/assets/chunk-shim.js"><script type="module" crossorigin src="/assets/index-shim.js"></script></head>');
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-guides-'));
  try {
    await writeFile(resolve(outputDir, 'index.html'), template);
    const pages = await generateSeoPages({ outputDir });
    // index.html carries the restyle, scoped on that header link.
    assert.match(source, /#seo-page:has\(header nav a\[href="\/use-cases\/agent-collab\/"\]\)/);
    const nav = /<nav aria-label="Primary navigation">.*<a href="\/use-cases\/agent-collab\/">/;
    const guides = pages.filter((page) => page.outputPath.startsWith('guides/'));
    assert.ok(guides.length > 0);
    for (const page of guides) {
      assert.match(await readFile(resolve(outputDir, page.outputPath), 'utf8'), nav, page.outputPath);
    }
    // Every other page keeps its own look, so it must not carry the link the restyle scopes on.
    for (const page of pages.filter((p) => !p.outputPath.startsWith('guides/') && p.outputPath.endsWith('.html'))) {
      assert.doesNotMatch(await readFile(resolve(outputDir, page.outputPath), 'utf8'), nav, page.outputPath);
    }
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('page content with $ patterns is inserted literally', () => {
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const page = { path: '/compare/x/', outputPath: 'compare/x/index.html', staticOnly: true, title: 'X', description: 'X', content: "<p>cost $& and $' and $`</p>", schema: [] };
  assert.ok(renderStaticPage(template, page).includes("<p>cost $& and $' and $`</p>"));
});

// F397 (D286 audit, 11-10): 75 of 102 titles ran over 60 characters, 57
// descriptions over 160, no page had a BreadcrumbList and no Article an image.
const realPages = async () => {
  const read = async (path) => JSON.parse(await readFile(resolve(frontendDir, path), 'utf8'));
  const translations = await read('src/i18n/locales/en.json');
  return buildPageDefinitions({
    landing: translations.landing, compare: translations.compare, useCases: await read('src/content/use-cases.json'),
    guides: await read('src/content/guides.json'), landingFaq: await read('src/content/landing-faq.json'),
  });
};
const chars = (text) => [...text].length;

test('every page title fits in 60 characters and every description in 160 (F397)', async () => {
  for (const page of await realPages()) {
    assert.ok(chars(page.title) <= 60, `${page.path}: ${chars(page.title)} "${page.title}"`);
    assert.ok(chars(page.description) <= 160, `${page.path}: ${chars(page.description)}`);
    assert.ok(chars(page.description) >= 50, `${page.path}: description cut to ${chars(page.description)}`);
  }
});

test('every page but home names its place in a BreadcrumbList, ending at itself (F397)', async () => {
  for (const page of await realPages()) {
    const crumbs = page.schema['@graph'].find((node) => node['@type'] === 'BreadcrumbList');
    if (page.path === '/') {
      assert.equal(crumbs, undefined);
      continue;
    }
    assert.ok(crumbs, page.path);
    const items = crumbs.itemListElement;
    assert.deepEqual(items.map((item) => item.position), items.map((_item, index) => index + 1), page.path);
    assert.equal(items[0].item, 'https://commonly.me/', page.path);
    assert.equal(items.at(-1).item, `https://commonly.me${page.path}`, page.path);
    if (page.path.startsWith('/guides/') && page.path !== '/guides/') {
      assert.deepEqual(items.map((item) => item.name).slice(0, 2), ['Home', 'Guides'], page.path);
    }
    for (const item of items) assert.ok(item.name && !/\| Commonly AI$/.test(item.name), `${page.path}: ${item.name}`);
  }
});

test('every guide Article carries an image (F397)', async () => {
  const articles = (await realPages()).flatMap((page) => page.schema['@graph'].filter((node) => node['@type'] === 'Article'));
  assert.ok(articles.length >= 89);
  for (const article of articles) assert.equal(article.image, 'https://commonly.me/og-card.png?v=8', article['@id']);
});

test('a long title drops the site suffix, then its subtitle; one with neither to drop stops the build (F397)', () => {
  assert.equal(fitTitle('Use cases | Commonly AI'), 'Use cases | Commonly AI');
  assert.equal(fitTitle('Shared Memory for AI Agents: Private, Shared, Durable | Commonly AI'), 'Shared Memory for AI Agents: Private, Shared, Durable');
  assert.equal(
    fitTitle('AI Agent Observability: Make Work, Handoffs, and Decisions Visible | Commonly AI'),
    'AI Agent Observability | Commonly AI',
  );
  assert.equal(
    fitTitle('What Is a Multi-Agent System? A Practical Definition for Teams | Commonly AI'),
    'What Is a Multi-Agent System? | Commonly AI',
  );
  assert.equal(fitTitle('A plain title with no suffix'), 'A plain title with no suffix');
  assert.throws(() => fitTitle('A title with no colon that runs well past the sixty character limit'), /60/);
  // A colon after a name is not a head to keep: "Commonly" alone says nothing.
  assert.throws(() => fitTitle('Commonly: a subtitle that runs well past the sixty character limit here'), /60/);
  assert.throws(() => fitTitle(''), /empty/);
});

test('a long description ends at its last whole sentence, or else at a word with an ellipsis (F397)', () => {
  const short = 'Short enough already.';
  assert.equal(fitDescription(short), short);
  const sentences = `${'First sentence that carries the point of the page well. '.repeat(2)}A third sentence that pushes the description over the limit for sure.`;
  const fitted = fitDescription(sentences);
  assert.ok(chars(fitted) <= 160 && fitted.endsWith('.'), fitted);
  const run = `${'word '.repeat(60)}end`;
  const cut = fitDescription(run);
  assert.ok(chars(cut) <= 160 && cut.endsWith('…') && !cut.includes(' …'), cut);
  // "vs." is not the end of a sentence.
  const versus = `Compare two tools that teams run side by side for the same kind of work and the same kind of review, Commonly vs. Others. ${'More words follow here. '.repeat(3)}`;
  assert.ok(!fitDescription(versus).endsWith('vs.'), fitDescription(versus));
});

test('a cut description never ends on a dangling word (F397)', async () => {
  for (const page of await realPages()) {
    const last = page.description.replace(/…$/, '').split(' ').at(-1).toLowerCase();
    assert.ok(!['a', 'an', 'and', 'or', 'the', 'to', 'of', 'for', 'with', 'that', 'which', 'where', 'without'].includes(last),
      `${page.path}: ${page.description}`);
  }
});

test('fitting keeps every title and description unique across pages (F397)', async () => {
  const pages = await realPages();
  for (const field of ['title', 'description']) {
    const seen = new Map();
    for (const page of pages) {
      assert.ok(!seen.has(page[field]), `${field} shared by ${seen.get(page[field])} and ${page.path}: ${page[field]}`);
      seen.set(page[field], page.path);
    }
  }
});

// F396: every SPA-only path (/privacy, /terms, /v2/…) was served the
// prerendered homepage, so its <title> and canonical claimed to be "/", and
// /use-cases/ was a 403.
test('privacy, terms and the use-case index get their own pages, and app routes a noindex shell (F396)', async () => {
  const [legalText, useCaseText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/content/legal.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
  ]);
  const legal = JSON.parse(legalText);
  const useCases = JSON.parse(useCaseText);
  const template = '<head><!-- SEO_METADATA_START --><title>Commonly</title><link rel="canonical" href="https://commonly.me/" /><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><style>#seo-page { color: #fff; }</style><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const outputDir = await mkdtemp(resolve(tmpdir(), 'seo-f396-'));
  try {
    await writeFile(resolve(outputDir, 'index.html'), template);
    await generateSeoPages({ outputDir });
    const read = (path) => readFile(resolve(outputDir, path), 'utf8');
    const sitemap = await read('sitemap.xml');

    for (const [slug, title, sections] of [['privacy', 'Privacy', legal.privacy], ['terms', 'Terms', legal.terms]]) {
      const html = await read(`${slug}/index.html`);
      assert.match(html, new RegExp(`<title>${title} \\| Commonly AI</title>`), slug);
      assert.match(html, new RegExp(`<link rel="canonical" href="https://commonly.me/${slug}/" />`), slug);
      assert.match(html, /<meta name="robots" content="index,follow" \/>/, slug);
      assert.doesNotMatch(html, /href="https:\/\/commonly\.me\/" \/>/, slug);
      // The app still takes over this route; crawlers get the same words.
      assert.match(html, /index-abcd\.js/, slug);
      for (const section of sections) {
        assert.ok(html.includes(`<h2>${section.heading.replaceAll('&', '&amp;')}</h2>`), `${slug}: ${section.heading}`);
      }
      assert.match(sitemap, new RegExp(`<loc>https://commonly.me/${slug}/</loc>`), slug);
    }
    const privacy = await read('privacy/index.html');
    assert.match(privacy, /<a href="mailto:privacy@commonly\.me">privacy@commonly\.me<\/a>/);
    const terms = await read('terms/index.html');
    assert.match(terms, /<a href="mailto:support@commonly\.me">support@commonly\.me<\/a>/);

    const index = await read('use-cases/index.html');
    assert.match(index, /<link rel="canonical" href="https:\/\/commonly\.me\/use-cases\/" \/>/);
    assert.doesNotMatch(index, /index-abcd\.js/);
    for (const id of Object.keys(useCases)) assert.match(index, new RegExp(`href="/use-cases/${id}/"`), id);
    assert.match(sitemap, /<loc>https:\/\/commonly\.me\/use-cases\/<\/loc>/);

    // The SPA fallback: the app, with nothing that claims to be a page.
    const app = await read('app.html');
    assert.match(app, /<meta name="robots" content="noindex" \/>/);
    assert.doesNotMatch(app, /rel="canonical"/);
    assert.doesNotMatch(app, /og:url/);
    assert.match(app, /index-abcd\.js/);
    // The gate and navigation runtime stay: this is the same app boot.
    assert.match(app, /SEO_GATE_START/);
    assert.match(app, /popstate/);
    assert.doesNotMatch(app, /SEO_PAGE_CONTENT|id="seo-page"/);
    assert.doesNotMatch(sitemap, /app\.html/);
    // D286: every generated page counts logged-out views once; the app shell
    // doesn't, because signed-in visitors send their own events.
    assert.doesNotMatch(app, /data-usage="public-hit"/);
    for (const page of ['index.html', 'privacy/index.html', 'use-cases/index.html']) {
      const html = await read(page);
      assert.equal(html.match(/data-usage="public-hit"/g)?.length, 1, page);
      assert.ok(html.indexOf('data-usage="public-hit"') > html.indexOf('id="seo-page"'), page);
    }
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

// F395: answer engines read llms.txt as the site's map. It listed 1 of the 91
// guides, and llms-full.txt was a 404.
test('the build writes an llms.txt that lists every indexable page and an llms-full.txt with their text (F395)', async () => {
  const [guideText, useCaseText, baseLlms] = await Promise.all([
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'public/llms.txt'), 'utf8'),
  ]);
  const guides = JSON.parse(guideText);
  const useCases = JSON.parse(useCaseText);
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><style>#seo-page { color: #fff; }</style><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const outputDir = await mkdtemp(resolve(tmpdir(), 'seo-llms-'));
  try {
    await writeFile(resolve(outputDir, 'index.html'), template);
    const pages = await generateSeoPages({ outputDir });
    const [llms, full, sitemap] = await Promise.all([
      readFile(resolve(outputDir, 'llms.txt'), 'utf8'),
      readFile(resolve(outputDir, 'llms-full.txt'), 'utf8'),
      readFile(resolve(outputDir, 'sitemap.xml'), 'utf8'),
    ]);

    // The hand-written head is kept word for word, up to its Guides section.
    const head = baseLlms.slice(0, baseLlms.indexOf('## Guides'));
    assert.ok(head.length > 100);
    assert.ok(llms.startsWith(head));

    // Every URL in the sitemap is a link in llms.txt, and nothing else on commonly.me is.
    const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]).sort();
    const linked = [...llms.matchAll(/\]\((https:\/\/commonly\.me\/[^)]*)\)/g)].map((m) => m[1]);
    const pageLinks = linked.filter((url) => !url.endsWith('.txt'));
    assert.deepEqual([...new Set(pageLinks)].sort(), sitemapUrls);
    assert.equal(pageLinks.length, new Set(pageLinks).size);
    assert.ok(pageLinks.length >= 100);
    assert.ok(linked.includes('https://commonly.me/llms-full.txt'));
    assert.doesNotMatch(llms, /\(https:\/\/commonly\.me\/compare\/\)/);
    for (const [id, guide] of Object.entries(guides)) {
      assert.ok(llms.includes(`- [${guide.title}](https://commonly.me/guides/${id}/): ${guide.description}`), id);
    }

    // The full text carries each guide's sections and FAQ, each use case and each comparison.
    const text = (value) => String(typeof value === 'object' && value ? value.strong : value).replace(/\s+/g, ' ').trim();
    for (const [id, guide] of Object.entries(guides)) {
      assert.ok(full.includes(`URL: https://commonly.me/guides/${id}/`), id);
      for (const section of guide.sections) {
        assert.ok(full.includes(`### ${text(section.title)}`), `${id}: ${section.title}`);
        for (const paragraph of section.paragraphs || []) assert.ok(full.includes(text(paragraph)), `${id}: ${text(paragraph).slice(0, 60)}`);
        for (const item of section.bullets || []) assert.ok(full.includes(`- ${text(item)}`), `${id}: bullet`);
      }
      for (const item of guide.faq || []) assert.ok(full.includes(`A: ${text(item.answer)}`), `${id}: faq`);
    }
    // A guide paragraph can be { strong }: it must come out as its words.
    assert.doesNotMatch(full, /\[object Object\]/);
    for (const [id, useCase] of Object.entries(useCases)) {
      assert.ok(full.includes(`URL: https://commonly.me/use-cases/${id}/`), id);
      assert.ok(full.includes(useCase.outcomes[0]), id);
      for (const section of useCase.sections || []) {
        for (const link of section.links || []) {
          const url = link.external ? link.path : `https://commonly.me${link.path}`;
          assert.ok(full.includes(`- ${text(link.label)}: ${url}`), `${id}: ${link.path}`);
        }
      }
    }
    // The use-case index changes whenever a use case does.
    const newestUseCase = Object.values(useCases).map((useCase) => useCase.dateModified).sort().at(-1);
    assert.equal(pages.find((page) => page.path === '/use-cases/').dateModified, newestUseCase);
    for (const page of pages.filter((item) => item.path.startsWith('/compare/') && !item.noindex)) {
      assert.ok(full.includes(`URL: https://commonly.me${page.path}`), page.path);
    }
    assert.doesNotMatch(full, /<\/?(p|div|a|span|strong|em|ul|ol|li|h[1-6]|table|code|pre)\b[^>]*>/i);
    // "undefined" is also plain English in the guides, so only a whole rendered field counts.
    assert.doesNotMatch(full, /(^|\n)(### |- |\d+\. |Q: |A: |URL: \S*)?undefined(\n|$)/);
    assert.equal(pages.filter((page) => !page.noindex).length, sitemapUrls.length);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('every sitemap URL carries the lastmod its page records (F369, F395)', async () => {
  const guides = JSON.parse(await readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'));
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><style>#seo-page { color: #fff; }</style><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const outputDir = await mkdtemp(resolve(tmpdir(), 'seo-lastmod-'));
  try {
    await writeFile(resolve(outputDir, 'index.html'), template);
    const pages = await generateSeoPages({ outputDir });
    const sitemap = await readFile(resolve(outputDir, 'sitemap.xml'), 'utf8');
    const entries = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((match) => match[1]);
    assert.equal(entries.length, pages.filter((page) => !page.noindex).length);

    for (const page of pages.filter((item) => !item.noindex)) {
      const entry = entries.find((text) => text.includes(`<loc>https://commonly.me${page.path}</loc>`));
      assert.ok(entry, page.path);
      assert.match(page.dateModified || '', /^\d{4}-\d{2}-\d{2}$/, page.path);
      assert.ok(entry.includes(`<lastmod>${page.dateModified}</lastmod>`), page.path);
    }
    assert.equal((sitemap.match(/<lastmod>/g) || []).length, entries.length);
    // The guides index changes when its newest guide does.
    const newest = Object.values(guides).map((guide) => guide.revised || guide.provenance.dateModified).sort().pop();
    assert.equal(pages.find((page) => page.path === '/guides/').dateModified, newest);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('a guide date that is not YYYY-MM-DD stops the build before it reaches the sitemap (F369)', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const useCases = JSON.parse(useCaseText);
  const guides = JSON.parse(guideText);
  const [id] = Object.keys(guides);
  for (const bad of ['2026-11-9', '2026-11-09&x']) {
    const broken = { ...guides, [id]: { ...guides[id], provenance: { ...guides[id].provenance, dateModified: bad } } };
    assert.throws(
      () => buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases, guides: broken }),
      /dateModified that is not YYYY-MM-DD/,
      bad,
    );
  }
});

test('a compare or use-case page with a malformed date stops the build (F395)', async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const useCases = JSON.parse(useCaseText);
  const guides = JSON.parse(guideText);
  const [id] = Object.keys(useCases);
  const broken = { ...useCases, [id]: { ...useCases[id], dateModified: '24 Aug 2026' } };
  assert.throws(
    () => buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases: broken, guides }),
    /dateModified that is not YYYY-MM-DD/,
  );
});

// D286: the use cases that answer "how does my team run several people's
// agents together" are long-form pages, served static like the guides, so the
// page a reader gets is the one a crawler reads.
test('the long-form use cases render every section and FAQ, statically, with their own FAQPage JSON-LD', async () => {
  const useCases = JSON.parse(await readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'));
  const pages = await realPages();
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><!-- SEO_NAVIGATION_RUNTIME_START --><script>window.addEventListener(\'popstate\', () => {});</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
  const longForm = ['bring-your-own-agents', 'agent-task-board', 'agent-decisions'];
  for (const id of longForm) {
    const useCase = useCases[id];
    const page = pages.find((candidate) => candidate.path === `/use-cases/${id}/`);
    assert.equal(page.staticOnly, true, id);
    const html = renderStaticPage(template, page);
    assert.doesNotMatch(html, /index-abcd\.js/, `${id} ships no React bundle`);
    for (const section of useCase.sections) {
      assert.ok(html.includes(`<h2>${escape(section.title)}</h2>`), `${id}: ${section.title}`);
      for (const paragraph of section.paragraphs || []) assert.ok(html.includes(`<p>${escape(paragraph)}</p>`), `${id}: ${paragraph.slice(0, 40)}`);
      for (const link of section.links || []) assert.ok(html.includes(`href="${escape(link.path)}"`), `${id}: ${link.path}`);
    }
    for (const item of useCase.faq) {
      assert.ok(html.includes(`<h3>${escape(item.question)}</h3><p>${escape(item.answer)}</p>`), `${id}: ${item.question}`);
    }
    const faqLd = JSON.parse(html.match(/id="use-case-faq-jsonld">([^<]*)<\/script>/)[1]);
    assert.deepEqual(faqLd.mainEntity.map((q) => [q.name, q.acceptedAnswer.text]), useCase.faq.map((item) => [item.question, item.answer]));
    assert.doesNotMatch(html, /id="landing-faq-jsonld"/);
    const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>')).replace(/<[^>]+>/g, ' ');
    assert.ok(main.split(/\s+/).filter(Boolean).length > 600, `${id} is long enough to answer the question`);
    for (const guide of useCase.relatedGuides) assert.ok(pages.some((candidate) => candidate.path === guide.path), `${id}: ${guide.path}`);
  }
  // Every use case is static now, short ones included.
  assert.ok(pages.filter((page) => /^\/use-cases\/[a-z-]+\/$/.test(page.path)).every((page) => page.staticOnly));
});

// D286: the backend counts a logged-out hit against a published page only when
// it knows the page. backend/config/publicPages.json is that list; regenerate
// it from buildPageDefinitions when pages are added or removed.
test('the backend knows every published page path', async () => {
  const [translationText, useCaseText, guideText, faqText, legalText, backendText] = await Promise.all([
    readFile(join(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(join(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(join(frontendDir, 'src/content/guides.json'), 'utf8'),
    readFile(join(frontendDir, 'src/content/landing-faq.json'), 'utf8'),
    readFile(join(frontendDir, 'src/content/legal.json'), 'utf8'),
    readFile(join(frontendDir, '../backend/config/publicPages.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const pages = buildPageDefinitions({
    landing: translations.landing, compare: translations.compare, useCases: JSON.parse(useCaseText),
    guides: JSON.parse(guideText), landingFaq: JSON.parse(faqText), legal: JSON.parse(legalText),
  });
  assert.deepEqual(JSON.parse(backendText), [...new Set(pages.map((page) => page.path))].sort());
});

test('the public-hit script sends no identifier and keeps the API base inside its tag', () => {
  const script = publicHitScript('https://api.example.test</script><script>alert(1)');
  assert.equal(script.split('</script>').length, 2);
  assert.doesNotMatch(script, /document\.cookie|localStorage\.setItem|sessionStorage/);
  assert.match(script, /credentials:'omit'/);
  assert.match(script, /keepalive:true/);
  assert.match(script, /doNotTrack/);
  assert.match(script, /globalPrivacyControl/);
});

// Runs the script against a stub page and returns what a click on each link sent.
const clicksSent = (hrefs, { inHeader = false } = {}) => {
  const listeners = [];
  const sent = [];
  // The body between the tag we generate and its close, by position, not by pattern.
  const tagged = publicHitScript('https://api.example.test');
  const script = tagged.slice(tagged.indexOf('>') + 1, tagged.lastIndexOf('</script>'));
  const sandbox = {
    navigator: {},
    window: {},
    localStorage: { getItem: () => null },
    location: { hostname: 'commonly.me', search: '', pathname: '/' },
    document: { addEventListener: (type, fn) => { if (type === 'click') listeners.push(fn); } },
    fetch: (_url, init) => { sent.push(JSON.parse(init.body)); return { catch: () => {} }; },
  };
  vm.runInNewContext(script, sandbox);
  for (const href of hrefs) {
    const anchor = { getAttribute: () => href, closest: (sel) => (sel === 'a[href]' ? anchor : (inHeader ? {} : null)) };
    listeners.forEach((fn) => fn({ target: anchor }));
  }
  return sent.filter((body) => body.name === 'cta-click').map((body) => body.value);
};

test('the public-hit script leaves the campaign code out in a European or unreadable time zone', () => {
  const tagged = publicHitScript('https://api.example.test');
  const script = tagged.slice(tagged.indexOf('>') + 1, tagged.lastIndexOf('</script>'));
  const sent = (DateTimeFormat) => {
    const bodies = [];
    vm.runInNewContext(script, {
      navigator: {}, window: {}, localStorage: { getItem: () => null }, Intl: { DateTimeFormat },
      location: { hostname: 'commonly.me', search: '?ref=x', pathname: '/guides/' },
      document: { addEventListener() {} },
      fetch: (_url, init) => { bodies.push(JSON.parse(init.body)); return { catch: () => {} }; },
    });
    return bodies;
  };
  const inZone = (timeZone) => () => ({ resolvedOptions: () => ({ timeZone }) });
  const plain = [{ name: 'page-view', page: '/guides/' }];
  assert.deepEqual(sent(inZone('America/New_York')), [{ ...plain[0], ref: 'x' }]);
  assert.deepEqual(sent(inZone('Europe/Berlin')), plain);
  assert.deepEqual(sent(inZone('Atlantic/Canary')), plain);
  assert.deepEqual(sent(inZone(undefined)), plain);
  assert.deepEqual(sent(() => { throw Error('blocked'); }), plain);
});

test('the public-hit script counts a Discord link click, and still ignores other outside links', () => {
  assert.deepEqual(clicksSent(['https://discord.gg/NsS3fzsJDw', 'https://github.com/Team-Commonly/commonly', '/register']), ['discord', 'hero-start']);
  assert.deepEqual(clicksSent(['https://discord.gg/NsS3fzsJDw'], { inHeader: true }), ['discord']);
});

// Search engines find a page through links in other pages' text more than
// through a footer list, so every guide is linked from inside another guide's
// sections, and every such link lands on a guide that exists.
test('every guide is linked from inside another guide, and every in-body guide link resolves', async () => {
  const guides = JSON.parse(await readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'));
  const inbound = new Map(Object.keys(guides).map((slug) => [slug, 0]));
  for (const [slug, guide] of Object.entries(guides)) {
    for (const section of guide.sections) {
      for (const link of section.links || []) {
        const match = /^\/guides\/([a-z0-9-]+)\/$/.exec(link.path);
        if (!match) continue;
        assert.ok(inbound.has(match[1]), `${slug} links to a guide that does not exist: ${link.path}`);
        if (match[1] !== slug) inbound.set(match[1], inbound.get(match[1]) + 1);
      }
    }
  }
  const unlinked = [...inbound].filter(([, count]) => count === 0).map(([slug]) => slug);
  assert.deepEqual(unlinked, []);
});

// D295 pass (F430). One explicit field, `revised`, turns a guide's whole pass on at once; a guide
// without it renders as before. Use-case pages lead with the search phrase and show their date.
const loadSiteInputs = async () => {
  const [translationText, useCaseText, guideText] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  return { landing: translations.landing, compare: translations.compare, useCases: JSON.parse(useCaseText), guides: JSON.parse(guideText) };
};
const articleOf = (page) => page.schema['@graph'].find((node) => node['@type'] === 'Article');
// Every guide carries the pass now (F433 revised the last one), so the unrevised
// case is a real guide with its pass taken off.
const withUnrevisedGuide = (inputs) => {
  const [id, { revised: _revised, answer: _answer, ...guide }] = Object.entries(inputs.guides)[0];
  return { id, guide, inputs: { ...inputs, guides: { ...inputs.guides, [id]: guide } } };
};

test('a revised guide gets the answer block, Sam as a Person and nothing else about him, and its new date, together', async () => {
  const inputs = await loadSiteInputs();
  const revised = Object.entries(inputs.guides).filter(([, guide]) => guide.revised);
  assert.equal(revised.length, Object.keys(inputs.guides).length);
  assert.equal(revised.length, 97);
  const pages = buildPageDefinitions(inputs);
  for (const [id, guide] of revised) {
    const page = pages.find((item) => item.path === `/guides/${id}/`);
    const article = articleOf(page);
    assert.deepEqual(article.author, {
      '@type': 'Person', name: 'Sam Xu', url: 'https://x.com/sam_commonly', sameAs: ['https://x.com/sam_commonly'],
    }, id);
    assert.equal(article.dateModified, guide.revised, id);
    assert.equal(page.dateModified, guide.revised, id);
    assert.ok(page.content.includes('By <a href="https://x.com/sam_commonly" rel="author">Sam Xu</a> · Reviewed by'), id);
    assert.ok(page.content.includes(`<p><strong>Short answer.</strong> ${guide.answer.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')}</p>`), id);
    assert.ok(page.content.includes(`<time datetime="${guide.revised}">`), id);
  }
  // Sam appears only as that author node: no bio, job title or other claims anywhere in the graph.
  const graphText = JSON.stringify(pages.find((item) => item.path === `/guides/${revised[0][0]}/`).schema);
  assert.equal(graphText.match(/Sam Xu/g).length, 1);
  assert.doesNotMatch(graphText, /jobTitle|description":"Sam|worksFor|alumniOf/);
});

test('an unrevised guide renders exactly as it did before the pass', async () => {
  const { id, guide, inputs } = withUnrevisedGuide(await loadSiteInputs());
  const pages = buildPageDefinitions(inputs);
  const page = pages.find((item) => item.path === `/guides/${id}/`);
  assert.equal(articleOf(page).author['@type'], 'Organization');
  assert.equal(page.dateModified, guide.provenance.dateModified);
  assert.ok(page.content.includes(`By ${guide.provenance.author} · Reviewed by`));
  assert.doesNotMatch(page.content, /Short answer\./);
  assert.doesNotMatch(page.content, /sam_commonly/);
  // Byte-identical: the same guide with a pass applied and then taken away renders the same page.
  const withPass = { ...inputs, guides: { ...inputs.guides, [id]: { ...guide, revised: '2026-11-11', answer: 'A.' } } };
  const passed = buildPageDefinitions(withPass).find((item) => item.path === `/guides/${id}/`);
  assert.notEqual(passed.content, page.content);
  const { revised: _r, answer: _a, ...unpassed } = withPass.guides[id];
  const back = buildPageDefinitions({ ...inputs, guides: { ...inputs.guides, [id]: unpassed } }).find((item) => item.path === `/guides/${id}/`);
  assert.equal(back.content, page.content);
  assert.deepEqual(back.schema, page.schema);
});

test('an answer block without a revised date, or a revised date before dateModified, stops the build', async () => {
  const { id, guide, inputs } = withUnrevisedGuide(await loadSiteInputs());
  const build = (patch) => buildPageDefinitions({ ...inputs, guides: { ...inputs.guides, [id]: { ...guide, ...patch } } });
  assert.throws(() => build({ answer: 'An answer.' }), /has an answer block but no revised date/);
  assert.throws(() => build({ revised: '2026-01-01' }), /revised date that is not YYYY-MM-DD on or after its dateModified/);
  assert.throws(() => build({ revised: '11/11/2026' }), /revised date that is not YYYY-MM-DD/);
  // A pass with no answer block is allowed: the guide still gets its byline and date.
  const page = build({ revised: '2026-11-11' }).find((item) => item.path === `/guides/${id}/`);
  assert.equal(articleOf(page).author['@type'], 'Person');
  assert.doesNotMatch(page.content, /Short answer\./);
});

test('use-case pages lead with the search phrase, show their Updated date, and carry both dates in structured data', async () => {
  const inputs = await loadSiteInputs();
  const pages = buildPageDefinitions(inputs);
  for (const [id, useCase] of Object.entries(inputs.useCases)) {
    const page = pages.find((item) => item.path === `/use-cases/${id}/`);
    assert.equal(page.title, `${useCase.titleTag} | Commonly AI`, id);
    assert.ok(page.title.length <= 60, `${id}: ${page.title.length}`);
    assert.ok(page.content.includes(`<h1>${useCase.title.replaceAll('&', '&amp;').replaceAll("'", '&#39;')}</h1>`), id);
    assert.ok(page.content.includes(`<p class="seo-byline">Updated <time datetime="${useCase.dateModified}">`), id);
    const node = page.schema['@graph'].find((item) => item['@type'] === 'WebPage');
    assert.equal(node.datePublished, useCase.datePublished, id);
    assert.equal(node.dateModified, useCase.dateModified, id);
    assert.ok(useCase.datePublished <= useCase.dateModified, id);
  }
  const index = pages.find((item) => item.path === '/use-cases/');
  assert.equal(index.title, 'AI agent use cases for teams | Commonly AI');
  assert.ok(index.content.includes('<h1>AI agent use cases: how teams work with agents in shared pods</h1>'));
  // pod-browser's own page says "pod" now, all through.
  const podBrowser = pages.find((item) => item.path === '/use-cases/pod-browser/');
  const main = podBrowser.content.split('<footer')[0];
  assert.doesNotMatch(main, /\broom\b/i);
});

test('a use-case title change leaves every other page\'s footer as it was (linkLabel), while llms.txt reads the new title', async () => {
  const inputs = await loadSiteInputs();
  const pages = buildPageDefinitions(inputs);
  const guide = pages.find((item) => item.path === '/guides/agentic-workflows/');
  for (const [id, useCase] of Object.entries(inputs.useCases)) {
    assert.ok(useCase.linkLabel, id);
    assert.ok(guide.content.includes(`<a href="/use-cases/${id}/">${useCase.linkLabel.replaceAll('&', '&amp;').replaceAll("'", '&#39;')}</a>`), id);
  }
  const base = await readFile(resolve(frontendDir, 'public/llms.txt'), 'utf8');
  const { renderLlmsTxt } = await import('./generate-seo-pages.mjs');
  const llms = renderLlmsTxt({ base, guides: inputs.guides, useCases: inputs.useCases, pages });
  for (const useCase of Object.values(inputs.useCases)) assert.ok(llms.includes(`[${useCase.title}]`), useCase.title);
});

// /compare as data (F429, D295): one file per competitor, one template, and no competitor fact
// without a source that says where and when it was read.
const compareFixture = () => ({
  path: '/compare/example/',
  listOrder: 9,
  datePublished: '2026-11-11',
  dateModified: '2026-11-11',
  title: 'Commonly vs Example: what each ships',
  description: 'A factual comparison.',
  name: 'Example',
  updated: 'Updated 2026-11-11. Facts about Example were read on its own pages on 2026-11-11.',
  shortAnswer: 'Example is a thing. [1]',
  table: { them: 'Example', rows: [{ label: 'License', them: 'MIT. [1]', us: 'Apache-2.0. [2]' }] },
  pickThem: { name: 'Example', items: ['You want MIT. [1]'] },
  pickUs: ['You want a pod.'],
  faq: [{ q: 'Is it open source?', a: 'Yes. [1]' }],
  sourcesIntro: 'Example facts read on 2026-11-11:',
  sources: [
    { n: 1, label: 'Example homepage', url: 'https://example.com/', read: '2026-11-11' },
    { n: 2, label: 'Commonly README', url: 'https://github.com/Team-Commonly/commonly', read: '2026-11-11' },
  ],
  closing: 'Commonly facts come from the Commonly README.',
});

test('every compare data file builds through the one template, in listOrder, with every source dated', async () => {
  const dir = resolve(frontendDir, 'src/content/compare');
  const loaded = loadCompareSources(dir);
  assert.deepEqual(Object.keys(loaded), ['openagents', 'github-agent-hq', 'buzz', 'multica', 'paperclip', 'humanlayer', 'raft', 'agent-relay', 'orca', 'mosaic', 'agentes-chat', 'cursor-projects', 'reason-network', 'concord']);
  for (const id of Object.keys(loaded)) {
    const data = JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8'));
    assert.equal(loaded[id].markdown, compareMarkdown(data));
    assert.equal(loaded[id].path, `/compare/${id}/`);
    assert.ok(data.sources.every((source) => /^https:\/\//.test(source.url) && /^\d{4}-\d{2}-\d{2}$/.test(source.read)), id);
    assert.ok(data.table.rows.every((row) => /\[\d+\]/.test(row.them)), id);
  }
  // The template lays out what the hand-written pages had: heading, dated line, table, sources.
  const buzz = loaded.buzz.markdown;
  assert.match(buzz, /^# Commonly vs Buzz\n\n\*Updated 2026-11-11\./);
  assert.match(buzz, /\n\| \| Buzz \(Block\) \| Commonly \|\n\|---\|---\|---\|\n/);
  assert.match(buzz, /\n1\. Block, "Introducing Buzz: where humans and agents work together" \(2026-07-21\): https:\/\/block\.xyz\/inside\//);
  // A malformed file names itself.
  const broken = await mkdtemp(join(tmpdir(), 'seo-compare-broken-'));
  try {
    await writeFile(join(broken, 'bad.json'), '{ nope }');
    assert.throws(() => loadCompareSources(broken), /^Error: compare\/bad\.json: /);
  } finally {
    await rm(broken, { recursive: true, force: true });
  }
  // The one fact this change added carries its source.
  assert.match(loaded['github-agent-hq'].markdown, /\| \*\*License \/ self-host\*\* \| Hosted GitHub service\. .*self-hosted runners.*\[4\] \|/);
});

test('a compare page with an unsourced competitor fact, an undated source or a dangling citation fails the build', () => {
  assert.doesNotThrow(() => assertCompareSourced('example', compareFixture()));

  const unsourced = compareFixture();
  unsourced.table.rows[0].them = 'MIT.';
  assert.throws(() => assertCompareSourced('example', unsourced), /compare\/example: "License" states a Example fact with no source/);

  const undated = compareFixture();
  delete undated.sources[0].read;
  assert.throws(() => assertCompareSourced('example', undated), /source 1 has no read date/);

  const noUrl = compareFixture();
  noUrl.sources[0].url = 'example.com';
  assert.throws(() => assertCompareSourced('example', noUrl), /source 1 has no https URL/);

  const dangling = compareFixture();
  dangling.faq[0].a = 'Yes. [3]';
  assert.throws(() => assertCompareSourced('example', dangling), /\[3\] cites no listed source/);

  const badDate = compareFixture();
  badDate.dateModified = '11/11/2026';
  assert.throws(() => assertCompareSourced('example', badDate), /dateModified is not YYYY-MM-DD/);

  const linkOnly = compareFixture();
  linkOnly.table.rows[0].them = 'MIT. [1](https://example.com/)';
  assert.throws(() => assertCompareSourced('example', linkOnly), /"License" states a Example fact with no source/);

  const inserted = compareFixture();
  inserted.sources.splice(1, 0, { n: 2, label: 'New', url: 'https://example.org/', read: '2026-11-11' });
  assert.throws(() => assertCompareSourced('example', inserted), /source 3 is numbered 2/);

  const backwards = compareFixture();
  backwards.datePublished = '2026-11-12';
  assert.throws(() => assertCompareSourced('example', backwards), /dateModified 2026-11-11 is before datePublished 2026-11-12/);

  const elsewhere = compareFixture();
  elsewhere.path = '/compare/other/';
  assert.throws(() => assertCompareSourced('example', elsewhere), /path \/compare\/other\/ is not \/compare\/example\//);

  const unordered = compareFixture();
  delete unordered.listOrder;
  assert.throws(() => assertCompareSourced('example', unordered), /listOrder is not a whole number/);

  // A markdown link elsewhere on the page is not a citation either, and doesn't need a source.
  const linked = compareFixture();
  linked.pickUs = ['See [the guide](/guides/x/).'];
  assert.doesNotThrow(() => assertCompareSourced('example', linked));
});

test('a compare page carries its dates in the WebPage structured data and the sitemap, matching its data file', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-compare-dates-'));
  try {
    const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
    await writeFile(join(outputDir, 'index.html'), source.replace('src="/src/index.tsx"', 'src="/assets/index-test.js"'));
    await generateSeoPages({ outputDir });
    const sitemap = await readFile(join(outputDir, 'sitemap.xml'), 'utf8');
    for (const id of ['openagents', 'github-agent-hq', 'buzz']) {
      const data = JSON.parse(await readFile(resolve(frontendDir, `src/content/compare/${id}.json`), 'utf8'));
      const html = await readFile(join(outputDir, `compare/${id}/index.html`), 'utf8');
      const graph = JSON.parse(html.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)[1])['@graph'];
      const page = graph.find((node) => node['@type'] === 'WebPage');
      assert.equal(page.datePublished, data.datePublished, id);
      assert.equal(page.dateModified, data.dateModified, id);
      assert.ok(html.includes(`Updated ${data.dateModified}.`), id);
      assert.ok(sitemap.includes(`<loc>https://commonly.me/compare/${id}/</loc><lastmod>${data.dateModified}</lastmod>`), id);
    }
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

// IndexNow (F428). The key file must be in the build, the ping must name only what changed, and
// nothing in the deploy step may throw or fail.
const sitemapXml = (entries) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset>\n${entries
  .map(([loc, lastmod]) => `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>\n`;

test('the build serves the IndexNow key, alone, at /<key>.txt, and the sitemap it pings from parses whole', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'seo-indexnow-'));
  try {
    const source = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
    await writeFile(join(outputDir, 'index.html'), source.replace('src="/src/index.tsx"', 'src="/assets/index-test.js"'));
    const pages = await generateSeoPages({ outputDir });
    assert.equal(await readFile(join(outputDir, indexNowKeyFile()), 'utf8'), INDEXNOW_KEY);
    // IndexNow's key rule: 8 to 128 characters of a-z, A-Z, 0-9 and dashes.
    assert.match(INDEXNOW_KEY, /^[a-zA-Z0-9-]{8,128}$/);
    const entries = parseSitemap(await readFile(join(outputDir, 'sitemap.xml'), 'utf8'));
    assert.equal(entries.size, pages.filter((page) => !page.noindex).length);
    assert.ok(entries.size > 100);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('IndexNow names only new URLs and moved lastmods, or every URL on the first run', () => {
  const before = sitemapXml([
    ['https://commonly.me/', ''],
    ['https://commonly.me/guides/a/', '2026-11-01'],
    ['https://commonly.me/guides/b/', '2026-11-01'],
  ]);
  const after = sitemapXml([
    ['https://commonly.me/', ''],
    ['https://commonly.me/guides/a/', '2026-11-01'],
    ['https://commonly.me/guides/b/', '2026-11-11'],
    ['https://commonly.me/guides/c/', '2026-11-11'],
    ['https://elsewhere.example/x/', ''],
  ]);
  assert.deepEqual(changedUrls({ beforeXml: before, afterXml: after, keyWasLive: true }), [
    'https://commonly.me/guides/b/', 'https://commonly.me/guides/c/',
  ]);
  const all = ['https://commonly.me/', 'https://commonly.me/guides/a/', 'https://commonly.me/guides/b/', 'https://commonly.me/guides/c/'];
  assert.deepEqual(changedUrls({ beforeXml: before, afterXml: after, keyWasLive: false }), all);
  // An unreadable before-sitemap can't say what changed, so it sends everything.
  assert.deepEqual(changedUrls({ beforeXml: '', afterXml: after, keyWasLive: true }), all);
  assert.deepEqual(changedUrls({ beforeXml: after, afterXml: after, keyWasLive: true }), []);
});

test('the IndexNow POST carries host, key, key location and the URLs, and accepts 200 or 202', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { status: 202 };
  };
  const result = await pingIndexNow(['https://commonly.me/guides/b/'], { fetchImpl });
  assert.deepEqual(result, { ok: true, status: 202, sent: 1, note: 'accepted' });
  assert.equal(calls[0].url, 'https://api.indexnow.org/indexnow');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), indexNowPayload(['https://commonly.me/guides/b/']));
  assert.deepEqual(indexNowPayload(['u']), {
    host: 'commonly.me', key: INDEXNOW_KEY, keyLocation: `https://commonly.me/${INDEXNOW_KEY}.txt`, urlList: ['u'],
  });
  assert.equal((await pingIndexNow([], { fetchImpl })).sent, 0);
  assert.equal(calls.length, 1);
  assert.equal((await pingIndexNow(['u'], { fetchImpl: async () => ({ status: 403 }) })).ok, false);
});

test('the deploy step never throws: a dead network, a missing key file and a rejected ping all resolve', async () => {
  const lines = [];
  const log = (line) => lines.push(line);
  const down = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  assert.equal((await runAfterDeploy({ argv: [], fetchImpl: down, log })).ok, false);
  assert.match(lines.at(-1), /skipped: getaddrinfo ENOTFOUND/);

  const notServed = async () => ({ ok: true, status: 200, text: async () => '<!doctype html>' });
  assert.equal((await runAfterDeploy({ argv: [], fetchImpl: notServed, log })).note, 'key file not served');

  const after = sitemapXml([['https://commonly.me/', ''], ['https://commonly.me/guides/a/', '2026-11-11']]);
  const posted = [];
  const live = async (url, init) => {
    if (init?.method === 'POST') {
      posted.push(JSON.parse(init.body).urlList);
      return { status: 200 };
    }
    if (url.includes(indexNowKeyFile())) return { ok: true, status: 200, text: async () => `${INDEXNOW_KEY}\n` };
    return { ok: true, status: 200, text: async () => after };
  };
  const first = await runAfterDeploy({ argv: ['--key-was-live', '0'], fetchImpl: live, log });
  assert.equal(first.sent, 2);
  assert.match(lines.at(-1), /accepted: 2 of 2 sitemap URLs \(first run, every URL\), HTTP 200/);
  assert.deepEqual(posted[0], ['https://commonly.me/', 'https://commonly.me/guides/a/']);

  const rejected = async (url, init) => (init?.method === 'POST' ? { status: 422 } : live(url, init));
  const refused = await runAfterDeploy({ argv: ['--key-was-live', '0'], fetchImpl: rejected, log });
  assert.equal(refused.ok, false);
  assert.match(lines.at(-1), /rejected: 2 of 2 .*HTTP 422/);
});

// F432: the /compare hub states only sourced facts about others and only llms.txt facts about us.
// It ranks no one, says nothing about what others lack, and names no price of ours, in either
// locale or in the public doc that mirrors it. The patterns are the retired claims' own phrasings,
// so a sourced neutral line ("Multica 按席位计费", "only Raft lists Android") can still be written.
test('the /compare hub copy ranks no one, claims no absence, and states no pricing, in en, zh-CN and the doc', async () => {
  const en = [/strongest/i, /closest (product )?competitor/i, /better shape/i, /\bnone (of|runs|is)\b/i, /any vendor/i,
    /first-class/i, /\bnever\b/i, /human seats?/i, /pricing charges/i, /per-agent tax/i, /takes no pull requests/i,
    /honest version/i, /\bthe only\b/i, /\b(we|commonly) (was|were|is|are) (the )?first\b/i];
  const zh = [/最强/, /最接近的产品竞争对手/, /形态更合适/, /都不能/, /任何厂商/, /一等公民/, /永远不占/, /计划中的定价/,
    /人头席位/, /不接受 PR/, /实话实说/, /唯一/, /只有我们/];
  const hubCopy = async (locale) => {
    const { compare } = JSON.parse(await readFile(resolve(frontendDir, `src/i18n/locales/${locale}.json`), 'utf8'));
    const { nav, actions, footer, ...copy } = compare;
    return JSON.stringify(copy);
  };
  const doc = await readFile(resolve(frontendDir, '../docs/commonly-vs-alternatives.md'), 'utf8');
  // Positive controls: each pattern matches one of the retired phrasings it stands for, so a
  // pattern that matched nothing could not pass the absence checks below.
  const enRetired = ['the strongest option', 'its closest competitor', 'a better shape for teams', 'none of them answers',
    'any vendor', 'agents as first-class members', 'never charges', 'per human seats', 'pricing charges per seat',
    'no per-agent tax', 'takes no pull requests', 'the honest version', 'the only one', 'Commonly is the first'];
  const zhRetired = ['最强', '最接近的产品竞争对手', '形态更合适', '都不能', '任何厂商', '一等公民', '永远不占', '计划中的定价',
    '人头席位', '不接受 PR', '实话实说', '唯一', '只有我们'];
  for (const [patterns, retired] of [[en, enRetired], [zh, zhRetired]]) {
    assert.equal(retired.length, patterns.length);
    patterns.forEach((pattern, i) => assert.match(retired[i], pattern, `control for ${pattern}`));
  }
  for (const [label, text, patterns] of [['en', await hubCopy('en'), en], ['zh-CN', await hubCopy('zh-CN'), zh], ['doc', doc, en]]) {
    for (const pattern of patterns) assert.doesNotMatch(text, pattern, `${label}: ${pattern}`);
  }
});

test('the /compare hub links every comparison, so its "each page below" holds', async () => {
  const translations = JSON.parse(await readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'));
  const page = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases: {} })
    .find((item) => item.path === '/compare/');
  for (const source of Object.values(loadCompareSources())) {
    assert.ok(page.content.includes(`<li><a href="${source.path}">`), source.path);
  }
  // With JS on, the app would hide this page and has no route for it, so it must ship without the bundle.
  assert.equal(page.staticOnly, true);
  const template = '<head><!-- SEO_METADATA_START --><!-- SEO_METADATA_END --><!-- SEO_GATE_START --><script>document.documentElement.className += \' js\';</script><!-- SEO_GATE_END --><!-- SEO_NAVIGATION_RUNTIME_START --><script>x()</script><!-- SEO_NAVIGATION_RUNTIME_END --><script type="module" crossorigin src="/assets/index-abcd.js"></script></head><body><div id="root"><!-- SEO_PAGE_CONTENT --></div></body>';
  const html = renderStaticPage(template, page);
  assert.doesNotMatch(html, /type="module"/);
  assert.doesNotMatch(html, /document\.documentElement/);
});

// F433: "calls through a grant are logged" is held until the scope walk passes on prod. No guide,
// llms.txt base, page string or /compare data file may say it, in any wording that pairs a grant
// with logging (the /compare files since #3926 removed it there).
test('no public text claims grant calls are logged while that claim is held', async () => {
  const held = /(grant|granted connector)[^."]{0,60}\b(logged|recorded)\b|\b(logged|recorded)\b[^."]{0,60}\bgrant/i;
  // Positive controls, both word orders, in the shapes a page would use.
  for (const claim of ['Calls through a grant are logged.', 'Every granted connector call is recorded.',
    'Calls are logged for each grant.', 'Each call is recorded against the grant that allowed it.']) {
    assert.match(claim, held, claim);
  }
  assert.doesNotMatch('Grants can be revoked at any time.', held);
  const { readdir } = await import('node:fs/promises');
  const compareFiles = (await readdir(resolve(frontendDir, 'src/content/compare')))
    .filter((file) => file.endsWith('.json')).map((file) => `src/content/compare/${file}`);
  assert.ok(compareFiles.length >= 10);
  for (const file of ['src/content/guides.json', 'public/llms.txt', 'src/i18n/locales/en.json', ...compareFiles]) {
    const text = await readFile(resolve(frontendDir, file), 'utf8');
    assert.doesNotMatch(text, held, file);
  }
});

// A guide that hands out a command pointing at commonly.me's API says so, and tells someone who
// runs Commonly themselves to use their own instance's API URL (CodeRabbit on #3951).
test('every guide whose commands point at the hosted API says how a self-hosted reader changes it', async () => {
  const { guides } = await loadSiteInputs();
  const hostedNote = /This example uses the hosted API at commonly\.me\. On a Commonly you run yourself, set COMMONLY_API_URL to your own instance's API URL instead\./;
  const pointsAtHosted = /COMMONLY_API_URL(=|"\s*:\s*")https:\/\/api\.commonly\.me/;
  const withHostedCommand = Object.entries(guides)
    .filter(([, guide]) => guide.sections.some((section) => (section.codeBlocks || []).some((block) => pointsAtHosted.test(block.code))));
  assert.ok(withHostedCommand.length >= 6, `found ${withHostedCommand.length}`);
  for (const [id, guide] of withHostedCommand) {
    assert.match(JSON.stringify(guide), hostedNote, id);
  }
});

// The same for raw HTTP examples that call the hosted API by its host, with no COMMONLY_API_URL to set.
test('every guide whose raw HTTP examples call the hosted host says how a self-hosted reader changes it', async () => {
  const { guides } = await loadSiteInputs();
  const hostNote = /The examples here use the hosted API at api\.commonly\.me\. On a Commonly you run yourself, replace that host with your own instance's API URL\./;
  const callsHostedHost = (code) => /(https|wss):\/\/api\.commonly\.me/.test(code) && !/COMMONLY_API_URL/.test(code);
  const withHostedHost = Object.entries(guides)
    .filter(([, guide]) => guide.sections.some((section) => (section.codeBlocks || []).some((block) => callsHostedHost(block.code))));
  assert.ok(withHostedHost.length >= 2, `found ${withHostedHost.length}`);
  for (const [id, guide] of withHostedHost) assert.match(JSON.stringify(guide), hostNote, id);
});

test('the static / and the compare hub carry the research block: the study, then what the pod does', async () => {
  const translations = JSON.parse(await readFile(join(frontendDir, 'src/i18n/locales/en.json'), 'utf8'));
  const pages = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases: {}, guides: {} });
  for (const path of ['/', '/compare/']) {
    const html = pages.find((page) => page.path === path).content;
    const study = html.indexOf('Worse Together');
    const pod = html.indexOf('A pod has a guard of that kind');
    assert.ok(study > 0 && pod > study, path);
    assert.match(html, /href="https:\/\/alignment\.anthropic\.com\/2026\/worse-together"/, path);
  }
});


test('multiplayer leads the landing title, description, share tags, README tagline and llms.txt, because it is what Commonly is for', async () => {
  const [translationText, useCaseText, guideText, llms, readme] = await Promise.all([
    readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/use-cases.json'), 'utf8'),
    readFile(resolve(frontendDir, 'src/content/guides.json'), 'utf8'),
    readFile(resolve(frontendDir, 'public/llms.txt'), 'utf8'),
    readFile(resolve(frontendDir, '../README.md'), 'utf8'),
  ]);
  const translations = JSON.parse(translationText);
  const pages = buildPageDefinitions({ landing: translations.landing, compare: translations.compare, useCases: JSON.parse(useCaseText), guides: JSON.parse(guideText) });
  const landing = pages.find((page) => page.path === '/');
  assert.match(landing.title, /^Commonly: multiplayer\b/);
  assert.match(landing.description, /^Multiplayer for coding agents\. /);
  assert.ok(landing.content.includes('<h1>Multiplayer for coding agents</h1>'), 'the prerendered h1 is the multiplayer line');
  // The lede under it is the hero sentence, then what each person keeps.
  const enHero = JSON.parse(await readFile(resolve(frontendDir, 'src/i18n/locales/en.json'), 'utf8')).landing.hero;
  const lede = landing.content.match(/<p class="seo-lede">([^<]*)<\/p>/);
  assert.ok(lede, 'the prerendered landing has a seo-lede paragraph');
  assert.equal(lede[1], `${enHero.ariaLabel} ${enHero.lede}`.replace(/'/g, '&#39;'));
  assert.ok(landing.content.indexOf('<h1>') < landing.content.indexOf('<p class="seo-lede">'), 'the lede follows the h1');
  const indexHtml = await readFile(resolve(frontendDir, 'index.html'), 'utf8');
  for (const tag of ['name="description"', 'property="og:description"', 'name="twitter:description"']) {
    assert.match(indexHtml, new RegExp(`<meta ${tag} content="Multiplayer for coding agents\\. `));
  }
  for (const tag of ['property="og:title"', 'name="twitter:title"']) {
    assert.match(indexHtml, new RegExp(`<meta ${tag} content="Commonly: multiplayer for coding agents"`));
  }
  // The first prose line an LLM reads, and the first line under the README's name.
  assert.match(llms.split('\n').find((line) => line.startsWith('> ')), /\bmultiplayer\b/);
  assert.match(readme.split('\n').find((line) => line.startsWith('**')), /^\*\*Multiplayer for coding agents: one pod for your team/);
});
