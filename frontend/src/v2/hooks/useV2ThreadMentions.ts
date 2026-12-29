import { useCallback, useMemo, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import type { V2Agent } from './useV2PodDetail';
import type { V2PodMember } from './useV2Pods';
import type { V2ComposerAskNote, V2ComposerMention, V2ComposerWarning } from '../components/V2Composer';
import { buildAgentUsername, rawAgentName } from '../utils/threadAgentIdentity';
import { agentConnectLink } from '../utils/agentConnectLink';
import { agentDisplayLabel, agentMentionValues, personDisplayLabel } from '../utils/mentionLabels';

type MentionReachState = 'listening' | 'gone-dark' | 'never-connected' | 'reachable' | 'unknown';

interface MentionAgentState {
  state: MentionReachState;
  fixCommand?: string;
  agentName?: string;
  instanceId?: string;
  connectPodId?: string;
  noSavedKey?: boolean;
  /** Placed on a computer, which starts it: nobody is told to connect it. */
  placed?: boolean;
  /** A push webhook's last delivery failed: it is not a listener that went quiet. */
  deliveryError?: unknown;
  /** Used only over MCP: it reads when opened in its app and never hears a mention. */
  mcpOnly?: boolean;
  /** F781: whose turns the viewer's ask spends; only on an agent they didn't install. */
  askCost?: Omit<V2ComposerAskNote, 'agentName'>;
}

interface MentionItem extends V2ComposerMention {
  labelLower: string;
  isAgent: boolean;
  reach?: MentionReachState;
}

interface UseV2ThreadMentionsArgs {
  members: V2PodMember[];
  agents: V2Agent[];
  agentStateByHandle: Map<string, MentionAgentState>;
  /**
   * The state of the one install the server routes a bare `@default` to, or
   * null. `default` is every default install's instanceId, so it is never a
   * key of agentStateByHandle; only a typed `@default` reads this.
   */
  routedDefaultState?: MentionAgentState | null;
  /**
   * The state of one install, read by its own agentName and instanceId. The
   * picker reads this first: a handle key can be missing (`default` never is
   * one), and the install's own row is the one it describes.
   */
  stateOfInstall?: (agent: V2Agent) => MentionAgentState | undefined;
  draft: string;
  setDraft: (value: string | ((current: string) => string)) => void;
  inputRef: RefObject<HTMLTextAreaElement>;
}

const getMentionContext = (text: string, cursor: number | null): { start: number; query: string } | null => {
  if (!text || cursor == null) return null;
  const atIndex = text.lastIndexOf('@', cursor - 1);
  if (atIndex < 0) return null;
  const beforeChar = text[atIndex - 1];
  if (beforeChar && !/\s|[([{"'`]/.test(beforeChar)) return null;
  const between = text.slice(atIndex + 1, cursor);
  if (/\s/.test(between)) return null;
  return { start: atIndex, query: between };
};

/** Composer-only mention state: candidates, reachability warnings, and insertion. */
export const useV2ThreadMentions = ({
  members,
  agents,
  agentStateByHandle,
  routedDefaultState = null,
  stateOfInstall,
  draft,
  setDraft,
  inputRef,
}: UseV2ThreadMentionsArgs) => {
  const { t } = useTranslation();
  const { currentUser } = useAuth();
  const selfUsername = (currentUser?.username || '').toLowerCase();
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionStart, setMentionStart] = useState(-1);
  const [mentionIndex, setMentionIndex] = useState(0);

  const mentionableItems = useMemo<MentionItem[]>(() => {
    const items: MentionItem[] = [];
    const seen = new Set<string>();
    const agentByUsername = new Map<string, V2Agent>();
    agents.forEach((agent) => {
      const name = rawAgentName(agent);
      if (name) agentByUsername.set(buildAgentUsername(name, agent.instanceId), agent);
    });

    const itemFromAgent = (agent: V2Agent, member?: V2PodMember): MentionItem | null => {
      const name = rawAgentName(agent);
      if (!name) return null;
      const username = buildAgentUsername(name, agent.instanceId);
      // F607: beside a sibling install the default's usual handle can wake the
      // sibling, so it gets its explicit `<agentName>-default` key.
      const { value, usualValue } = agentMentionValues(agent, agents);
      // F645: the row reads as the name people know (never the runtime
      // agentName); the handle it inserts is in the subtitle.
      const label = agentDisplayLabel(agent, member, value);
      // F781: the install's own row first. An agent whose runtime name is
      // `default` has no handle key at all, and would lose its reach line.
      const row = stateOfInstall?.(agent) || agentStateByHandle.get(value) || agentStateByHandle.get(usualValue)
        || agentStateByHandle.get(name.toLowerCase());
      const reach = row?.state;
      const webhookFailed = Boolean(row?.deliveryError);
      const subtitle = reach === 'never-connected'
        ? t(row?.mcpOnly ? 'podChat.mentionState.typeaheadMcpOnly' : 'podChat.mentionState.typeaheadNever', { handle: value })
        : reach === 'gone-dark'
          ? t(webhookFailed ? 'podChat.mentionState.typeaheadWebhook' : 'podChat.mentionState.typeaheadDark', { handle: value })
          : t('podChat.mentions.agentSubtitle', { handle: value });
      return {
        id: username,
        label,
        labelLower: `${label} ${agent.displayName || ''} ${name} ${username} ${value}`.toLowerCase(),
        subtitle,
        // The member is the agent's User row, which also supplies the thread's
        // profile_picture and user_id. Keep those two surfaces on one identity.
        avatar: member ? (member.profilePicture || null) : (agent.profilePicture || null),
        kind: 'agent',
        seed: member?._id || agent.userId || `${name}:${agent.instanceId || 'default'}`,
        isAgent: true,
        value,
        reach,
      };
    };

    members.forEach((member) => {
      const username = member.username || '';
      if (!username) return;
      const key = username.toLowerCase();
      // Never offer the person their own handle. It was the first suggestion
      // for any prefix of their name, so Enter mentioned themself and the
      // agent they meant never woke (C14 rehearsal, 2026-10-20).
      if (selfUsername && key === selfUsername) return;
      if (seen.has(key)) return;
      seen.add(key);
      const agent = agentByUsername.get(key);
      if (agent) {
        const item = itemFromAgent(agent, member);
        if (item) items.push(item);
        return;
      }
      const label = personDisplayLabel(member);
      items.push({
        id: member._id || username,
        label,
        labelLower: `${label} ${username}`.toLowerCase(),
        subtitle: t('podChat.mentions.memberSubtitle', { handle: username }),
        avatar: member.profilePicture || null,
        kind: 'human',
        seed: member._id || username,
        isAgent: false,
        value: username,
      });
    });

    agents.forEach((agent) => {
      const name = rawAgentName(agent);
      if (!name) return;
      const username = buildAgentUsername(name, agent.instanceId);
      if (seen.has(username)) return;
      seen.add(username);
      const item = itemFromAgent(agent);
      if (item) items.push(item);
    });
    return items;
  }, [agentStateByHandle, agents, members, selfUsername, stateOfInstall, t]);

  // A typed handle's state. `@default` reaches whichever install the server
  // routes it to, so it reads that install's row and no other, and nothing
  // when there is none. Never the handle map's `default` entry: an agent whose
  // own name is `default` would put another install's row there.
  const typedHandleState = useCallback((handle: string) => (
    handle === 'default' ? routedDefaultState || undefined : agentStateByHandle.get(handle)
  ), [agentStateByHandle, routedDefaultState]);

  const warnings = useMemo<V2ComposerWarning[]>(() => {
    if (!draft.includes('@')) return [];
    const tokens: string[] = draft.match(/@([a-z0-9][\w-]*)/gi) || [];
    const seen = new Set<string>();
    return tokens.reduce<V2ComposerWarning[]>((rows, token) => {
      const agentName = token.slice(1).toLowerCase();
      const state = typedHandleState(agentName);
      if (!state || (state.state !== 'gone-dark' && state.state !== 'never-connected') || seen.has(agentName)) {
        return rows;
      }
      seen.add(agentName);
      const connectLink = state.noSavedKey ? agentConnectLink(state) : '';
      rows.push({
        agentName,
        state: state.state,
        fixCommand: state.fixCommand,
        ...(state.placed ? { placed: true } : {}),
        ...(connectLink ? { connectLink } : {}),
        ...(state.deliveryError ? { webhookFailed: true } : {}),
        ...(state.state === 'never-connected' && state.mcpOnly ? { mcpOnly: true } : {}),
      });
      return rows;
    }, []);
  }, [typedHandleState, draft]);

  // F781: whose turns each mentioned agent's answer spends, for an agent the
  // viewer didn't install. An agent with a reach warning gets that instead:
  // whether it hears at all comes first.
  const askNotes = useMemo<V2ComposerAskNote[]>(() => {
    if (!draft.includes('@')) return [];
    const tokens: string[] = draft.match(/@([a-z0-9][\w-]*)/gi) || [];
    const seen = new Set<string>();
    return tokens.reduce<V2ComposerAskNote[]>((rows, token) => {
      const agentName = token.slice(1).toLowerCase();
      const state = typedHandleState(agentName);
      const cost = state?.askCost;
      if (!state || !cost || seen.has(agentName)) return rows;
      if (state.state === 'gone-dark' || state.state === 'never-connected') return rows;
      if (cost.kind !== 'owner-turns' && cost.kind !== 'own-setup') return rows;
      seen.add(agentName);
      rows.push({
        agentName,
        kind: cost.kind,
        ...(typeof cost.owner === 'string' && cost.owner ? { owner: cost.owner } : {}),
        ...(cost.approvesFirst ? { approvesFirst: true } : {}),
        ...(typeof cost.approver === 'string' && cost.approver ? { approver: cost.approver } : {}),
      });
      return rows;
    }, []);
  }, [typedHandleState, draft]);

  const filteredMentions = useMemo(() => {
    if (!mentionOpen) return [];
    const query = mentionQuery.trim().toLowerCase();
    // Prefix matches first, and agents before people among equals, so Enter
    // lands on the agent the person is most likely addressing. Otherwise the
    // pod's own order holds.
    const prefix = (item: MentionItem) => (
      (item.value || '').toLowerCase().startsWith(query) || item.label.toLowerCase().startsWith(query)
    );
    return mentionableItems
      .map((item, order) => ({ item, order }))
      .filter(({ item }) => item.labelLower.includes(query))
      .sort((a, b) => (Number(prefix(b.item)) - Number(prefix(a.item)))
        || (Number(b.item.isAgent) - Number(a.item.isAgent))
        || (a.order - b.order))
      .map(({ item }) => item)
      .slice(0, 8);
  }, [mentionOpen, mentionQuery, mentionableItems]);

  const updateMentionState = useCallback((nextValue: string, cursorPosition: number | null) => {
    const context = getMentionContext(nextValue, cursorPosition);
    if (!context) {
      setMentionOpen(false);
      setMentionQuery('');
      setMentionStart(-1);
      return;
    }
    setMentionOpen(true);
    setMentionQuery(context.query);
    setMentionStart(context.start);
    setMentionIndex(0);
  }, []);

  const selectMention = useCallback((item: V2ComposerMention) => {
    const input = inputRef.current;
    if (!input) return;
    const cursor = input.selectionStart ?? draft.length;
    const start = mentionStart >= 0 ? mentionStart : draft.lastIndexOf('@', cursor);
    if (start < 0) return;
    const insert = `@${item.value || item.label}`;
    setDraft(`${draft.slice(0, start)}${insert} ${draft.slice(cursor)}`);
    setMentionOpen(false);
    setMentionQuery('');
    setMentionStart(-1);
    requestAnimationFrame(() => {
      const nextCursor = start + insert.length + 1;
      input.focus();
      input.setSelectionRange(nextCursor, nextCursor);
    });
  }, [draft, inputRef, mentionStart, setDraft]);

  return {
    mentionOpen,
    setMentionOpen,
    mentionIndex,
    setMentionIndex,
    filteredMentions,
    warnings,
    askNotes,
    updateMentionState,
    selectMention,
  };
};
