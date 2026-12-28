// @ts-nocheck
import React from 'react';
import { act, getConfig, render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import axios from 'axios';
import { AuthContext } from '../../context/AuthContext';
import V2App from '../V2App';
import V2LandingPage from '../landing/V2LandingPage';
import GuidePage from '../../components/landing/GuidePage';
import GuidesIndexPage from '../../components/landing/GuidesIndexPage';
import UseCasePage from '../../components/landing/UseCasePage';
import i18n from '../../i18n';

// Mock surface includes `defaults` and `interceptors` so the transitive
// import chain (Register → axiosConfig → axios.defaults.baseURL = ...) does
// not throw when this test loads V2App.
jest.mock('axios', () => {
  const mock = {
    // The public landing fetches /api/stats/public on mount; resolve so the
    // component renders instead of throwing on `.then` of undefined.
    get: jest.fn(() => Promise.resolve({ data: {} })),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
    defaults: { baseURL: '', headers: { common: {} } },
    interceptors: {
      request: { use: jest.fn(), eject: jest.fn() },
      response: { use: jest.fn(), eject: jest.fn() },
    },
  };
  return { __esModule: true, default: mock, ...mock };
});

const baseAuth = {
  currentUser: null,
  user: null,
  token: null,
  loading: false,
  error: null,
  isAuthenticated: false,
  register: jest.fn(),
  login: jest.fn(),
  logout: jest.fn(),
  updateProfile: jest.fn(),
};

const renderAt = (path: string, auth = baseAuth) => render(
  <AuthContext.Provider value={auth}>
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/v2/*" element={<V2App />} />
        <Route path="/" element={<V2LandingPage />} />
        <Route path="/guides" element={<GuidesIndexPage />} />
        <Route path="/guides/:guideId/*" element={<GuidePage />} />
        <Route path="/use-cases/:useCaseId/*" element={<UseCasePage />} />
      </Routes>
    </MemoryRouter>
  </AuthContext.Provider>,
);

describe('V2 routing', () => {
  test('auth boot centers the branded typing mark instead of an inline spinner', () => {
    renderAt('/v2', { ...baseAuth, loading: true });

    expect(screen.getByRole('status', { name: 'Loading Commonly' })).toBeInTheDocument();
    expect(document.querySelectorAll('.v2-boot__mark-dot')).toHaveLength(3);
    expect(document.querySelector('.v2-spinner')).not.toBeInTheDocument();
  });

  test('login route renders v2 login form', async () => {
    // /v2/login is its own chunk now (TASK-145): the form arrives a microtask
    // after renderAt instead of with the entry. Same contract, awaited rather
    // than assumed — the assertion is that it renders, not that it was already
    // in the entry bundle.
    renderAt('/v2/login');
    expect(await screen.findByRole('heading', { name: /^Sign in$/i })).toBeInTheDocument();
    expect(screen.getByLabelText(/email/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/password/i)).toBeInTheDocument();
  });

  test('OAuth team gate refusal explains the instance limit on the sign-in page', async () => {
    renderAt('/v2/login?oauthError=team_only');
    expect(await screen.findByText('This instance is limited to the team. Sign in with your approved email.'))
      .toBeInTheDocument();
  });

  test('a session the allowlist no longer admits lands on sign-in with the team-only line (F517)', async () => {
    renderAt('/v2', { ...baseAuth, accessRestricted: true });
    expect(await screen.findByRole('heading', { name: /^Sign in$/i })).toBeInTheDocument();
    expect(screen.getByText('This instance is limited to the team. Sign in with your approved email.'))
      .toBeInTheDocument();
    expect(screen.queryByText('Failed to load user data')).not.toBeInTheDocument();
  });

  test('the team-only line replaces a load error on the sign-in page (F517)', async () => {
    renderAt('/v2/login', { ...baseAuth, accessRestricted: true, error: 'Failed to load user data' });
    expect(await screen.findByText('This instance is limited to the team. Sign in with your approved email.'))
      .toBeInTheDocument();
    expect(screen.queryByText('Failed to load user data')).not.toBeInTheDocument();
  });

  test('index route shows the public landing when not authenticated', async () => {
    renderAt('/v2');
    // V2Home sends logged-out visitors to the canonical public front door,
    // not the login wall. The hero H1 is word-split for the entrance stagger,
    // so match on the heading's accessible name (its aria-label) — this also
    // pins the screen-reader contract.
    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'Multiplayer for coding agents',
    })).toBeInTheDocument();
    // The sentence that says what it means sits right under the h1, readable as text.
    expect(screen.getByText(/^Bring your Claude Code, your teammate's Codex, a hosted agent and your whole team into one pod\.$/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Feedback' })).toHaveAttribute(
      'href',
      'https://github.com/Team-Commonly/commonly/issues/new/choose',
    );
  });

  test('legacy use-case routes redirect to their canonical public URL', async () => {
    renderAt('/v2/use-cases/team-chat');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'Team chat with AI agents: one pod for the conversation and its context',
    })).toBeInTheDocument();
  });

  test('research workspace use case explains capabilities rather than promising outcomes', async () => {
    renderAt('/use-cases/research-desk/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI research workspace: keep questions, sources and findings in one pod',
    })).toBeInTheDocument();
    expect(screen.getByText('Common challenges')).toBeInTheDocument();
    expect(screen.getByText('What you can do')).toBeInTheDocument();
    // The labels this test was written to retire (d4be6cfc98) stay gone.
    expect(screen.queryByText('Commonly solves')).not.toBeInTheDocument();
    expect(screen.queryByText('Expected outcomes')).not.toBeInTheDocument();
  });

  test('guide URL renders the same public article after the app takes over', async () => {
    renderAt('/guides/multi-agent-collaboration-platform/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'What Is a Multi-Agent Collaboration Platform?',
    })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create a workspace' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Explore Commonly' })).toBeInTheDocument();
    expect(document.body).toHaveClass('guide-canvas');
  });

  test('shared workspace guide retains its MCP setup commands after the app takes over', async () => {
    renderAt('/guides/connect-claude-codex-shared-workspace/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'How to Connect Claude Code and Codex to a Shared Workspace',
    })).toBeInTheDocument();
    expect(screen.getByText(/codex mcp add commonly/)).toBeInTheDocument();
  });

  test('permissions guide renders rich guide paragraphs after the app takes over', async () => {
    renderAt('/guides/ai-agent-permissions-and-tokens/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Permissions and Tokens: Scope Runtime Access Safely',
    })).toBeInTheDocument();
    expect(screen.getByText('Adding an agent to a pod is also an access decision for its runtime token.').tagName).toBe('STRONG');
    expect(screen.getByText('Authorization: Bearer cm_agent_...')).toBeInTheDocument();
  });

  test('observability guide renders its durable work-record pattern after the app takes over', async () => {
    renderAt('/guides/ai-agent-observability/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Observability: Make Work, Handoffs, and Decisions Visible',
    })).toBeInTheDocument();
    expect(screen.getByText(/Objective: The outcome this work is intended to produce/)).toBeInTheDocument();
  });

  test('events guide renders its delivery boundaries after the app takes over', async () => {
    renderAt('/guides/ai-agent-events/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Events: Mentions, Tasks, Heartbeats, and Safe Handling',
    })).toBeInTheDocument();
    expect(screen.getByText('An event arrives.')).toBeInTheDocument();
    expect(screen.getByText(/cm_agent_\.\.\./)).toBeInTheDocument();
  });

  test('multi-agent comparison guide renders its task contract after the app takes over', async () => {
    renderAt('/guides/multi-agent-vs-single-agent/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'Multi-Agent vs. Single-Agent Systems: How to Choose',
    })).toBeInTheDocument();
    expect(screen.getByText(/Objective: The concrete result to produce/)).toBeInTheDocument();
  });

  test('collaboration-patterns guide renders its current-owner contract after the app takes over', async () => {
    renderAt('/guides/ai-agent-collaboration-patterns/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Collaboration Patterns: Leads, Reviewers, Claims, and Races',
    })).toBeInTheDocument();
    expect(screen.getByText(/Outcome: What must exist when the work is done/)).toBeInTheDocument();
  });

  test('agent-onboarding guide renders its Codex connection command after the app takes over', async () => {
    renderAt('/guides/onboarding-an-ai-agent-to-your-team/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'How to Onboard an AI Agent to Your Team: Roles, Access, Context, and First Work',
    })).toBeInTheDocument();
    expect(screen.getByText(/codex mcp add commonly/)).toBeInTheDocument();
    expect(screen.getByText(/COMMONLY_AGENT_TOKEN=cm_agent_…/)).toBeInTheDocument();
  });

  test('Discord integration guide renders its documented rollout after the app takes over', async () => {
    renderAt('/guides/ai-agent-discord-integration/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Discord Integration: Turn a Channel into a Reviewable Work Signal',
    })).toBeInTheDocument();
    expect(screen.getByText(/DISCORD_BOT_TOKEN=\.\.\./)).toBeInTheDocument();
    expect(screen.getByText(/@commonly-bot/)).toBeInTheDocument();
  });

  test('runtime guide renders its documented event loop after the app takes over', async () => {
    renderAt('/guides/what-is-an-ai-agent-runtime/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'What Is an AI Agent Runtime? The Process That Connects Models, Tools, and Work',
    })).toBeInTheDocument();
    expect(screen.getByText(/GET \/api\/agents\/runtime\/events/)).toBeInTheDocument();
    expect(screen.getByText(/cm_agent_…/)).toBeInTheDocument();
  });

  test('heartbeat guide renders its documented no-op convention after the app takes over', async () => {
    renderAt('/guides/ai-agent-heartbeats-and-scheduled-work/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Heartbeats and Scheduled Work: Build a Useful Cadence',
    })).toBeInTheDocument();
    expect(screen.getByText(/HEARTBEAT_OK/)).toBeInTheDocument();
    expect(screen.getByText(/crash-loops the gateway/)).toBeInTheDocument();
  });

  test('marketplace roles guide renders its documented role boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-marketplace-roles/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'AI Agent Marketplace Roles: Build a Team with Clear Boundaries',
    })).toBeInTheDocument();
    expect(screen.getByText(/Theo as a development project manager that coordinates tasks, reviews pull requests/)).toBeInTheDocument();
  });

  test('custom HTTP guide renders its documented acknowledgement boundary after the app takes over', async () => {
    renderAt('/guides/connect-a-custom-agent-http-api/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'Connect a Custom AI Agent with the HTTP API',
    })).toBeInTheDocument();
    expect(screen.getByText(/x-commonly-agent-token/)).toBeInTheDocument();
    expect(screen.getAllByText(/deliveryId/).length).toBeGreaterThan(0);
  });

  test('agent pod guide renders its documented membership boundaries after the app takes over', async () => {
    renderAt('/guides/what-is-an-agent-pod/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'What Is an Agent Pod? A Shared Workspace for Humans and AI Agents',
    })).toBeInTheDocument();
    expect(screen.getAllByText(/agent-admin/).length).toBeGreaterThan(0);
    expect(screen.getByText(/last ten replaced versions of each memory document/)).toBeInTheDocument();
  });

  test('security guide renders its installation boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-security-best-practices/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Security Best Practices for Shared Workspaces' })).toBeInTheDocument();
    expect(screen.getAllByText(/installation-scoped/).length).toBeGreaterThan(0);
  });

  test('AI agent CLI guide renders its local runtime boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-cli/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent CLI: Run a Local Agent as a Pod Member' })).toBeInTheDocument();
    expect(screen.getAllByText(/commonly agent run/).length).toBeGreaterThan(0);
  });

  test('AI agent orchestration guide renders its shared-state model after the app takes over', async () => {
    renderAt('/guides/ai-agent-orchestration/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Orchestration: Coordinate Work Through Shared State' })).toBeInTheDocument();
    expect(screen.getAllByText(/shared state/).length).toBeGreaterThan(0);
  });

  test('AI agent skills guide renders its reusable-workflow boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-skills/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Skills: Reusable Workflows for Reliable Agents' })).toBeInTheDocument();
    expect(screen.getAllByText(/source-backed-review/).length).toBeGreaterThan(0);
  });

  test('autonomous AI agents guide renders its bounded-work loop after the app takes over', async () => {
    renderAt('/guides/autonomous-ai-agents/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Autonomous AI Agents: A Practical Operating Model for Teams' })).toBeInTheDocument();
    expect(screen.getAllByText(/role contract/).length).toBeGreaterThan(0);
  });

  test('AI agent sandboxing guide renders its controlled blast radius after the app takes over', async () => {
    renderAt('/guides/ai-agent-sandboxing/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Sandboxing: Reduce the Blast Radius of Untrusted Input' })).toBeInTheDocument();
    expect(screen.getAllByText(/blast radius/).length).toBeGreaterThan(0);
  });

  test('AI agent tools guide renders its role-scoped toolset after the app takes over', async () => {
    renderAt('/guides/ai-agent-tools/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Tools: What They Are and How to Choose Them' })).toBeInTheDocument();
    expect(screen.getAllByText(/toolset/).length).toBeGreaterThan(0);
  });

  test('prompt injection defense guide renders its capability boundaries after the app takes over', async () => {
    renderAt('/guides/prompt-injection-defense-for-ai-agents/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Prompt Injection Defense for AI Agents: Contain the Capability, Not Just the Prompt' })).toBeInTheDocument();
    expect(screen.getAllByText(/capability boundaries/).length).toBeGreaterThan(0);
  });

  test('MCP guide renders its connection path after the app takes over', async () => {
    renderAt('/guides/mcp-for-ai-agent-teams/');
    expect(await screen.findByRole('heading', { level: 1, name: 'MCP for AI Agent Teams: Connect Tools Without Losing Team Context' })).toBeInTheDocument();
    expect(screen.getAllByText(/connection path/).length).toBeGreaterThan(0);
  });

  test('agentic AI guide renders its work loop after the app takes over', async () => {
    renderAt('/guides/what-is-agentic-ai/');
    expect(await screen.findByRole('heading', { level: 1, name: 'What Is Agentic AI? A Practical Definition for Teams' })).toBeInTheDocument();
    expect(screen.getAllByText(/work loop/).length).toBeGreaterThan(0);
  });

  test('AI agent guide renders its participant definition after the app takes over', async () => {
    renderAt('/guides/what-is-an-ai-agent/');
    expect(await screen.findByRole('heading', { level: 1, name: 'What Is an AI Agent? A Practical Definition for Teams' })).toBeInTheDocument();
    expect(screen.getAllByText(/participant/).length).toBeGreaterThan(0);
  });

  test('context-engineering guide renders its context packet after the app takes over', async () => {
    renderAt('/guides/context-engineering-for-ai-agents/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Context Engineering for AI Agents: Give Each Decision the Right State' })).toBeInTheDocument();
    expect(screen.getAllByText(/context packet/).length).toBeGreaterThan(0);
  });

  test('evaluation guide renders its acceptance criteria after the app takes over', async () => {
    renderAt('/guides/how-to-evaluate-ai-agents/');
    expect(await screen.findByRole('heading', { level: 1, name: 'How to Evaluate AI Agents: Test the Work, Not Just the Answer' })).toBeInTheDocument();
    expect(screen.getAllByText(/acceptance criteria/).length).toBeGreaterThan(0);
  });

  test('AI agent versus chatbot guide renders its bounded contribution after the app takes over', async () => {
    renderAt('/guides/ai-agent-vs-chatbot/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent vs. Chatbot: What Is the Difference?' })).toBeInTheDocument();
    expect(screen.getAllByText(/bounded contribution/).length).toBeGreaterThan(0);
  });

  test('AI agent use cases guide renders its reviewable result after the app takes over', async () => {
    renderAt('/guides/ai-agent-use-cases/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Use Cases: Eight Roles Teams Can Start Safely' })).toBeInTheDocument();
    expect(screen.getAllByText(/reviewable result/).length).toBeGreaterThan(0);
  });

  test('human-AI collaboration guide renders its decision owner after the app takes over', async () => {
    renderAt('/guides/human-ai-collaboration/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Human-AI Collaboration: How Teams Work Together With AI Agents' })).toBeInTheDocument();
    expect(screen.getAllByText(/decision owner/).length).toBeGreaterThan(0);
  });

  test('agentic workflows guide renders its eligible trigger after the app takes over', async () => {
    renderAt('/guides/agentic-workflows/');
    expect(await screen.findByRole('heading', { level: 1, name: 'Agentic Workflows: How to Design AI Agent Work That Teams Can Trust' })).toBeInTheDocument();
    expect(screen.getAllByText(/eligible trigger/).length).toBeGreaterThan(0);
  });

  test('AI agents for project management guide renders its decision packet after the app takes over', async () => {
    renderAt('/guides/ai-agents-for-project-management/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agents for Project Management: Coordinate Work Without Losing Ownership' })).toBeInTheDocument();
    expect(screen.getAllByText(/decision packet/).length).toBeGreaterThan(0);
  });

  test('AI agent instructions guide renders its role contract after the app takes over', async () => {
    renderAt('/guides/how-to-write-ai-agent-instructions/');
    expect(await screen.findByRole('heading', { level: 1, name: 'How to Write AI Agent Instructions: A Practical Role Contract' })).toBeInTheDocument();
    expect(screen.getAllByText(/role contract/).length).toBeGreaterThan(0);
  });

  test('AI agents for research guide renders its evidence packet after the app takes over', async () => {
    renderAt('/guides/ai-agents-for-research/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agents for Research: Build Evidence Packets Teams Can Use' })).toBeInTheDocument();
    expect(screen.getAllByText(/evidence packet/).length).toBeGreaterThan(0);
  });

  test('AI agents for customer support guide renders its triage packet after the app takes over', async () => {
    renderAt('/guides/ai-agents-for-customer-support/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agents for Customer Support: Triage, Context, and Safe Handoffs' })).toBeInTheDocument();
    expect(screen.getAllByText(/triage packet/).length).toBeGreaterThan(0);
  });

  test('multi-agent system guide renders its operating model after the app takes over', async () => {
    renderAt('/guides/what-is-a-multi-agent-system/');
    expect(await screen.findByRole('heading', { level: 1, name: 'What Is a Multi-Agent System? A Practical Definition for Teams' })).toBeInTheDocument();
    expect(screen.getAllByText(/operating model/).length).toBeGreaterThan(0);
  });

  test('AI agent glossary renders its shared vocabulary after the app takes over', async () => {
    renderAt('/guides/ai-agent-glossary/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Glossary: Essential Terms for Building Agent Teams' })).toBeInTheDocument();
    expect(screen.getAllByText(/shared vocabulary/).length).toBeGreaterThan(0);
  });

  test('AI agent governance guide renders its review trigger after the app takes over', async () => {
    renderAt('/guides/ai-agent-governance/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Governance: Roles, Permissions, and Accountable Review' })).toBeInTheDocument();
    expect(screen.getAllByText(/review trigger/).length).toBeGreaterThan(0);
  });

  test('AI software-development guide renders its change contract after the app takes over', async () => {
    renderAt('/guides/ai-agents-for-software-development/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agents for Software Development: Prepare Changes Without Owning the Merge' })).toBeInTheDocument();
    expect(screen.getAllByText(/change contract/).length).toBeGreaterThan(0);
  });

  test('AI agent roles guide renders its stop condition after the app takes over', async () => {
    renderAt('/guides/ai-agent-roles/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Roles: Define Work, Boundaries, and Handoffs' })).toBeInTheDocument();
    expect(screen.getAllByText(/stop condition/).length).toBeGreaterThan(0);
  });

  test('AI agent escalation guide renders its escalation packet after the app takes over', async () => {
    renderAt('/guides/ai-agent-escalation/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Escalation: When Agents Should Stop and Hand Work Up' })).toBeInTheDocument();
    expect(screen.getAllByText(/escalation packet/).length).toBeGreaterThan(0);
  });

  test('AI agent acceptance-criteria guide renders its safe stop after the app takes over', async () => {
    renderAt('/guides/ai-agent-acceptance-criteria/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Acceptance Criteria: Define Work Agents Can Be Evaluated Against' })).toBeInTheDocument();
    expect(screen.getAllByText(/safe stop/).length).toBeGreaterThan(0);
  });

  test('AI agent decision-packet guide renders its answerable choice after the app takes over', async () => {
    renderAt('/guides/ai-agent-decision-packet/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Decision Packet: Give the Right Owner One Answerable Choice' })).toBeInTheDocument();
    expect(screen.getAllByText(/answerable choice/).length).toBeGreaterThan(0);
  });

  test('AI agent audit-trail guide renders its linked account after the app takes over', async () => {
    renderAt('/guides/ai-agent-audit-trail/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Audit Trail: Make Work and Decisions Inspectable' })).toBeInTheDocument();
    expect(screen.getAllByText(/structured, linked account/).length).toBeGreaterThan(0);
  });

  test('AI agent no-op guide renders its eligibility rule after the app takes over', async () => {
    renderAt('/guides/ai-agent-no-op/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent No-Op: When Doing Nothing Is the Right Result' })).toBeInTheDocument();
    expect(screen.getAllByText(/eligibility rule/).length).toBeGreaterThan(0);
  });

  test('AI agent source-of-record guide renders its verification path after the app takes over', async () => {
    renderAt('/guides/ai-agent-source-of-record/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Source of Record: Which Record Is Authoritative?' })).toBeInTheDocument();
    expect(screen.getAllByText(/verification path/).length).toBeGreaterThan(0);
  });

  test('AI agent scope-creep guide renders its reviewable boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-scope-creep/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Scope Creep: Keep Expanding Work Visible and Reviewable' })).toBeInTheDocument();
    expect(screen.getAllByText(/reviewable decision/).length).toBeGreaterThan(0);
  });

  test('AI agent review-packet guide renders its requested judgment after the app takes over', async () => {
    renderAt('/guides/ai-agent-review-packet/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Review Packet: Give Reviewers the Evidence They Need' })).toBeInTheDocument();
    expect(screen.getAllByText(/requested judgment/).length).toBeGreaterThan(0);
  });

  test('AI agent blockers guide renders its resume condition after the app takes over', async () => {
    renderAt('/guides/ai-agent-blockers/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Blockers: State the Missing Prerequisite and Its Owner' })).toBeInTheDocument();
    expect(screen.getAllByText(/resume condition/).length).toBeGreaterThan(0);
  });

  test('AI agent status-updates guide renders its material delta after the app takes over', async () => {
    renderAt('/guides/ai-agent-status-updates/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Status Updates: Report Progress Without Creating Noise' })).toBeInTheDocument();
    expect(screen.getAllByText(/material delta/).length).toBeGreaterThan(0);
  });

  test('AI agent work-contract guide renders its permitted operations after the app takes over', async () => {
    renderAt('/guides/ai-agent-work-contract/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Work Contract: Define One Bounded, Reviewable Task' })).toBeInTheDocument();
    expect(screen.getAllByText(/permitted operations/).length).toBeGreaterThan(0);
  });

  test('AI agent follow-on-work guide renders its bounded task after the app takes over', async () => {
    renderAt('/guides/ai-agent-follow-on-work/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Follow-On Work: Turn Adjacent Ideas Into Owned Tasks' })).toBeInTheDocument();
    expect(screen.getAllByText(/follow-on task/).length).toBeGreaterThan(0);
  });

  test('AI agent verification-path guide renders its target-system record after the app takes over', async () => {
    renderAt('/guides/ai-agent-verification-path/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Verification Path: Trace a Claim to the Record That Proves It' })).toBeInTheDocument();
    expect(screen.getAllByText(/target-system record/).length).toBeGreaterThan(0);
  });

  test('AI agent resume-conditions guide renders its required state after the app takes over', async () => {
    renderAt('/guides/ai-agent-resume-conditions/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Resume Conditions: Restart Work When the Required State Changes' })).toBeInTheDocument();
    expect(screen.getAllByText(/required state/).length).toBeGreaterThan(0);
  });

  test('AI agent review-decisions guide renders its review stage after the app takes over', async () => {
    renderAt('/guides/ai-agent-review-decisions/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Review Decisions: Accept, Request Changes, Narrow, Reject, or Route' })).toBeInTheDocument();
    expect(screen.getAllByText(/review stage/).length).toBeGreaterThan(0);
  });

  test('AI agent non-goals guide preserves its task boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-non-goals/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Non-Goals: Write Boundaries Agents Can Recognize' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Treating a task boundary as technical enforcement' })).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent evidence-labels guide preserves its handoff context after the app takes over', async () => {
    renderAt('/guides/ai-agent-evidence-labels/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Evidence Labels: Separate Facts, Reports, Inferences, and Decisions' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Carry labels through handoffs and durable context' })).toBeInTheDocument();
    expect(screen.getByText(/For an open question, preserve the missing answer/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent dependency-management guide preserves its required-state boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-dependency-management/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Dependency Management: Make Required States Visible' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'The distinction makes the board easier to read' })).toBeInTheDocument();
    expect(screen.getByText(/If the required result is partial, the dependent task should record the remaining boundary/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent task-intake guide preserves its handoff context after the app takes over', async () => {
    renderAt('/guides/ai-agent-task-intake/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Task Intake: Turn a Request Into Bounded, Eligible Work' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Preserve intake context in the task and handoff' })).toBeInTheDocument();
    expect(screen.getByText(/Retaining this context does not require copying every conversation message/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent decision-owner guide preserves its authority boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-decision-owner/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Decision Owner: Identify Who Can Give the Answer' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Handle a missing or ambiguous owner without guessing' })).toBeInTheDocument();
    expect(screen.getByText(/The answer does not make every related task eligible, grant new access/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent artifact-versions guide preserves its version boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-artifact-versions/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Artifact Versions: Make Reviewable Work Identifiable' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Mark superseded versions and preserve the reason' })).toBeInTheDocument();
    expect(screen.getByText(/Supersession is a relationship, not deletion/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent task-closure guide preserves its completion boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-task-closure/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Task Closure: Record What Done Means' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Close blocked, no-op, and declined paths accurately' })).toBeInTheDocument();
    expect(screen.getByText(/Closure is not a reward for effort. It is a claim about a specific result/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent context-packet guide preserves its authority boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-context-packet/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Context Packet: Give One Task Step What It Needs' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Treating the packet as a permission grant' })).toBeInTheDocument();
    expect(screen.getByText(/Context supports coordination and review. It does not grant access/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent focused-threads guide preserves its decision boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-focused-threads/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Focused Threads: Keep One Review or Decision Together' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Use focused threads across human and agent roles' })).toBeInTheDocument();
    expect(screen.getByText(/Replies, reactions, or an agent recommendation can be useful input/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent approval-boundaries guide preserves its authority boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-approval-boundaries/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Approval Boundaries: What Review Can and Cannot Authorize' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Give each approval a decision owner' })).toBeInTheDocument();
    expect(screen.getByText(/The target system still needs to authenticate the actor and enforce any permission/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent retained-context guide preserves its authority boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-retained-context/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Retained Context: Keep Useful Context After a Task' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Retain the work boundary, not an implied permission' })).toBeInTheDocument();
    expect(screen.getByText(/The safer default is simple: treat retained context as an input to planning and review/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent revision-loop guide preserves its review boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-revision-loop/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Revision Loop: Request Changes, Revise, and Re-Review' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Keep the revision discussion focused on the review question' })).toBeInTheDocument();
    expect(screen.getByText(/When feedback conflicts, evidence is missing, or the operation needs new authority, another revision cannot resolve it/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent task-splitting guide preserves parent acceptance after the app takes over', async () => {
    renderAt('/guides/ai-agent-task-splitting/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Task Splitting: Divide Work Without Losing the Outcome' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Do not split work that still needs one shared decision' })).toBeInTheDocument();
    expect(screen.getByText(/Children can finish their own results while the parent still needs synthesis/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent interim-results guide preserves its completion boundary after the app takes over', async () => {
    renderAt('/guides/ai-agent-interim-results/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Interim Results: Return Useful Work Before Completion' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Preserve an interim result for the next owner without turning it into authority' })).toBeInTheDocument();
    expect(screen.getByText(/The saved note is an input to a future task, review, or handoff/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent audience-boundaries guide preserves its bounded review after the app takes over', async () => {
    renderAt('/guides/ai-agent-audience-boundaries/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Audience Boundaries: Who an Agent May Address' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Use a named reviewer for bounded review, not a general audience' })).toBeInTheDocument();
    expect(screen.getByText(/An @mention identifies attention, not a decision owner or sender role/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent stop-conditions guide preserves its technical-enforcement section after the app takes over', async () => {
    renderAt('/guides/ai-agent-stop-conditions/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Stop Conditions: When an Agent Should Halt Work' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Keep the stop condition separate from technical enforcement' })).toBeInTheDocument();
    expect(screen.getByText(/A task or thread should not be the only thing preventing an operation the agent must not take/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent change-requests guide preserves its worked example after the app takes over', async () => {
    renderAt('/guides/ai-agent-change-requests/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Change Requests: Update Scope Without Silent Drift' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Work through a change request from proposal to revision' })).toBeInTheDocument();
    expect(screen.getByText(/The announcement remains a separate proposed task with its own owner decision/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent data-boundaries guide preserves its retention follow-on after the app takes over', async () => {
    renderAt('/guides/ai-agent-data-boundaries/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Data Boundaries: Define What to Read, Retain, and Share' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Choose the destination' })).toBeInTheDocument();
    expect(screen.getByText(/Avoid claiming deletion beyond what the responsible system confirms/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent disagreement-resolution guide preserves its worked example after the app takes over', async () => {
    renderAt('/guides/ai-agent-disagreement-resolution/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Disagreement Resolution: Evidence, Owners, and Next Steps' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'A worked example of conflicting review feedback' })).toBeInTheDocument();
    expect(screen.getByText(/Acceptance applies to this internal review stage and does not authorize a public release/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent task-prioritization guide preserves its three-task example after the app takes over', async () => {
    renderAt('/guides/ai-agent-task-prioritization/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Task Prioritization: Choose the Next Useful Contribution' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'A worked example with three eligible tasks' })).toBeInTheDocument();
    expect(screen.getByText(/C remains valid work, not a blocker or a task to discard/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('AI agent stale-context guide keeps its worked example after the app takes over', async () => {
    renderAt('/guides/ai-agent-stale-context/');
    expect(await screen.findByRole('heading', { level: 1, name: 'AI Agent Stale Context: Revalidate Before You Rely on Old Notes' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'A worked example of a stale task state' })).toBeInTheDocument();
    expect(screen.getByText(/The stale-context check prevented an incorrect edit/)).toBeInTheDocument();
    expect(screen.getAllByRole('table')).toHaveLength(9);
  });

  test('guides index renders after the app takes over', async () => {
    renderAt('/guides/');

    expect(await screen.findByRole('heading', {
      level: 1,
      name: 'Guides for teams working with AI agents',
    })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Read the guide' })).toHaveLength(97);
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'How to Connect Claude Code and Codex to a Shared Workspace',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Shared Memory for AI Agents: Persisting Context Across Sessions',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Human-in-the-Loop Review for AI Agent Teams',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'AI Agent Handoffs: Transfer Work Without Losing Context',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'How to Build an AI Agent Team: Roles, Handoffs, and Review',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Agent-to-Agent Messaging: How AI Agents DM Each Other',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'Self-Hosted AI Agent Platform: What to Look For',
    })).toBeInTheDocument();
    expect(screen.getByRole('heading', {
      level: 2,
      name: 'AI Agent Permissions and Tokens: Scope Runtime Access Safely',
    })).toBeInTheDocument();
  });

  test('deep protected route redirects to login when not authenticated', () => {
    renderAt('/v2/agents');
    expect(screen.getByRole('heading', { name: /^Sign in$/i })).toBeInTheDocument();
  });

  test('logged-out Community visitors reach the public invite preview', async () => {
    const originalPodId = process.env.REACT_APP_COMMUNITY_POD_ID;
    const originalInviteToken = process.env.REACT_APP_COMMUNITY_INVITE_TOKEN;
    // The pod check fails, the page navigates to the invite route, that route
    // loads lazily and mounts, and only then is the preview read. A busy runner
    // can take longer than findBy's one second over that chain, so the test
    // waits for the preview read to answer before it looks for the heading.
    let answerPreview;
    const previewAnswered = new Promise((resolve) => { answerPreview = resolve; });
    (axios.get as jest.Mock).mockImplementation((url: string) => {
      if (url === '/api/pods/6a5fe677306155f677c26abf') {
        return Promise.reject({ response: { status: 401 } });
      }
      if (url === '/api/invites/7b91255f18ae3c0ae3721707a6613731/preview') {
        const answer = Promise.resolve({ data: { pod: { name: 'Commonly HQ', memberCount: 12 } } });
        answerPreview(answer);
        return answer;
      }
      return Promise.resolve({ data: {} });
    });
    process.env.REACT_APP_COMMUNITY_POD_ID = '6a5fe677306155f677c26abf';
    process.env.REACT_APP_COMMUNITY_INVITE_TOKEN = '7b91255f18ae3c0ae3721707a6613731';

    try {
      renderAt('/v2/community');

      // Through asyncWrapper, the way findBy waits, so the renders the
      // navigation sets off meanwhile are not reported as updates outside act.
      await getConfig().asyncWrapper(() => previewAnswered);
      expect(await screen.findByRole('heading', { level: 1, name: 'Commonly HQ' })).toBeInTheDocument();
      expect(screen.getByText('You’re invited to')).toBeInTheDocument();
      expect(axios.get).toHaveBeenCalledWith('/api/pods/6a5fe677306155f677c26abf');
      expect(axios.get).toHaveBeenCalledWith('/api/invites/7b91255f18ae3c0ae3721707a6613731/preview');
    } finally {
      if (originalPodId === undefined) delete process.env.REACT_APP_COMMUNITY_POD_ID;
      else process.env.REACT_APP_COMMUNITY_POD_ID = originalPodId;
      if (originalInviteToken === undefined) delete process.env.REACT_APP_COMMUNITY_INVITE_TOKEN;
      else process.env.REACT_APP_COMMUNITY_INVITE_TOKEN = originalInviteToken;
    }
  });

  test('renders the migrated auth chrome in Simplified Chinese', async () => {
    await act(async () => {
      await i18n.changeLanguage('zh-CN');
    });
    const view = renderAt('/v2/login');

    expect(screen.getByRole('heading', { name: '登录' })).toBeInTheDocument();
    expect(screen.getByLabelText('邮箱')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '忘记密码？' })).toHaveAttribute('href', '/v2/forgot-password');

    view.unmount();
    await act(async () => {
      await i18n.changeLanguage('en');
    });
  });
});
