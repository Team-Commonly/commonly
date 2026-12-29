import React, { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import V2Lightbox, { type V2LightboxImage } from './V2Lightbox';
import { Link, useNavigate } from 'react-router-dom';
import type { TFunction } from 'i18next';
import { Trans, useTranslation } from 'react-i18next';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import V2Avatar from './V2Avatar';
import V2GithubPrCard, { parseGithubPrUrls } from './V2GithubPrCard';
import V2ApprovalCard from './V2ApprovalCard';
import V2BYOHandoffCard from './V2BYOHandoffCard';
import V2GigCard from './V2GigCard';
import V2RunTraceLink from './V2RunTraceLink';
import { newKeyLinkFor, normalizeAgentKey } from '../utils/agentConnectLink';
import V2DecisionCard, {
  type V2DecisionCardData, type V2DecisionRuling, type V2HandBackMessageLinks,
} from './V2DecisionCard';
import V2MessageActions, { type V2RenderedReaction } from './V2MessageActions';
import { V2Message } from '../hooks/useV2PodDetail';
import { formatRelativeTime } from '../utils/grouping';
import { useAuth } from '../../context/AuthContext';
import { useV2Api } from '../hooks/useV2Api';
import { getSignedAttachmentUrl } from '../../utils/signedAttachmentUrl';
import { messageImageUrl } from '../utils/messageImageUrl';
import { kernelLineText } from '../utils/kernelLineText';
import { nameList } from '../utils/nameList';
import { bareLinkPattern, trimBareLink } from '../utils/bareLinks';
import { ShellGlyph } from '../icons/glyphs';

import CardRenderBoundary from '../cards/CardRenderBoundary';
import {
  MentionPinsContext, renderWithMentions, useMentionIdentityLabels, useMentionLabels,
} from './V2MentionChip';
import { mentionPinsFor } from '../utils/mentionLabels';

const V2UICard = lazy(() => import('../cards/V2UICard'));

const SYSTEM_NOTICE_KEYS: Record<string, string> = {
  'agent-stopped': 'agentStopped',
  'agent-removed': 'agentRemoved',
  'agent-offline': 'agentOffline',
  'agent-unsandboxed-pod': 'agentUnsandboxedPod',
  'agent-turn-not-started': 'agentTurnNotStarted',
  'agent-turn-given-up': 'agentTurnGivenUp',
  'agent-paused': 'agentPaused',
  'agent-not-connected': 'agentNotConnected',
  'mention-unanswered': 'mentionUnanswered',
  'agents-waiting': 'agentsWaiting',
  'run-request-refused': 'runRequestRefused',
  'run-request-declined': 'runRequestDeclined',
  'request-not-taken': 'requestNotTaken',
  'agent-needs-new-key': 'agentNeedsNewKey',
  'run-request-ended': 'runRequestEnded',
  'wake-gave-up': 'wakeGaveUp',
  'connection-ended': 'connectionEnded',
  'ingest-token-ended': 'ingestTokenEnded',
  'chat-token-ended': 'chatTokenEnded',
  'feed-token-ended': 'feedTokenEnded',
  'bot-id-ended': 'botIdEnded',
  'app-install-ended': 'appInstallEnded',
  'invite-links-ended': 'inviteLinksEnded',
  'agent-webhook-ended': 'agentWebhookEnded',
  'agent-keys-ended': 'agentKeysEnded',
};

// Stands in for the pod list while the line is translated: a pod may be named
// "{{name}}", and i18next would fill that in with the agent's name.
const POD_LIST = '\uE000';

/**
 * F872: why an agent run without a sandbox is silent, and which pods to close.
 * Names come only on a line in its owner's private chat; anywhere else the line
 * only says there are others. A stored line without any of this means its own pod.
 * Nor does it say whether "Who can join" would close that pod, so it gives the
 * way that always works: remove the agent.
 */
const unsandboxedLine = (
  payload: V2Message['payload'], t: TFunction, language: string,
): { textKey: string; pods: string } => {
  const podNames = payload?.podNames || [];
  const elsewhere = payload?.elsewhere || 0;
  const labels = [
    ...(payload?.here || !(podNames.length || elsewhere) ? [t('podChat.unsandboxedPods.here')] : []),
    ...podNames.map((name) => t('podChat.unsandboxedPods.named', { name })),
    ...(elsewhere ? [t(elsewhere > 1 ? 'podChat.unsandboxedPods.others' : 'podChat.unsandboxedPods.another')] : []),
  ];
  const said = payload?.refused ? 'agentUnsandboxedRefused' : 'agentUnsandboxedPod';
  return {
    textKey: `podChat.systemActions.${said}${payload?.leaveOnly === false ? '' : 'Leave'}`,
    pods: nameList(labels, language),
  };
};

export const MessageMarkdownImage = ({ src, alt }: React.ImgHTMLAttributes<HTMLImageElement>) => {
  const safeSrc = messageImageUrl(src);
  if (safeSrc) return <SignedImage src={safeSrc} alt={alt || ''} />;
  // Keep the destination usable without initiating a browser image request.
  if (src && /^(?:https?:\/\/|\/)/i.test(src)) {
    return <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a>;
  }
  return <span>{alt || src}</span>;
};

// Minimal v2-scoped markdown renderer. Plain HTML elements (no MUI), so
// styling stays in v2.css under `.v2-msg__content`. The body comes pre-stripped
// of [[file:...]] / [[reactions:...]] tokens above, so this is purely for
// agent-authored prose: bold/italic, lists, inline code, fenced code, links.

export const messageMarkdownComponents = {
  img: MessageMarkdownImage,
  // react-markdown passes its mdast `node` to every component; spreading it
  // onto the DOM element renders node="[object Object]".
  a: ({ children, node: _node, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) => (
    <a {...props} target="_blank" rel="noopener noreferrer">{renderWithMentions(children)}</a>
  ),
  p: ({ children }: React.HTMLAttributes<HTMLParagraphElement>) => (
    <p>{renderWithMentions(children)}</p>
  ),
  li: ({ children }: React.HTMLAttributes<HTMLLIElement>) => (
    <li>{renderWithMentions(children)}</li>
  ),
  // Inline code vs fenced code share `<code>`; only fenced code is wrapped in
  // `<pre>`. Both fall through to v2.css selectors `.v2-msg__content code`
  // and `.v2-msg__content pre`. Mentions inside code are NOT transformed.
  // Fenced code past six lines collapses (direction C).
  pre: ({ node: _node, ...props }: React.HTMLAttributes<HTMLPreElement> & ExtraProps) => <CollapsiblePre {...props} />,
};

interface V2MessageRowProps {
  message: V2Message;
  // A settled decision replaces its source request/reply with the durable
  // ruling row. Keep the source id as a secondary landing anchor so Activity
  // links to the request still land on that one visible answer.
  sourceMessageId?: string | number;
  // DecisionRequest data is deliberately joined by the thread container,
  // not parsed from the agent's prose. The message is the durable timeline
  // anchor; the queue owns the choices and resolution state.
  decision?: V2DecisionCardData;
  onDecisionRuled?: (decisionId: string, ruling: V2DecisionRuling) => void;
  // A decision's durable ruling is an ordinary human reply. This marker only
  // supplies the small transcript label; it never turns arbitrary prose into
  // a decision result.
  isDecisionRuling?: boolean;
  isLead?: boolean;
  // Map of agent-user username → per-installation displayName, so messages
  // authored by an installed agent render as "Engineer (Nova)" instead of the
  // raw User row username "openclaw-nova". Frontend-only display layer; the
  // underlying User row is unchanged.
  agentDisplayNames?: Map<string, string>;
  // `agentName:instanceId` → Bring your own's connect link, only for agents the
  // viewer owns and has never connected (F339). An agent-not-connected notice
  // for one of these tells its owner so and links there.
  ownerConnectLinks?: Map<string, string>;
  // `agentName:instanceId` of the agents the viewer owns: a new-key notice links
  // only its owner to where the key is made.
  ownedAgentKeys?: Set<string>;
  // F509: this is an agent's join note, and that agent is listening now.
  introConnectedNow?: boolean;
  // Lowercased author key → runtime short name (`codex`, `claude`, …), the
  // mono tag after the time on agent rows (direction C). Absent = no tag.
  agentTags?: Map<string, string>;
  // Lowercased set of strings we treat as agent author bylines (both raw
  // usernames and displayNames). The backend may serve either shape on
  // `message.user.username`, so we gate click behavior on a known set.
  agentAuthorKeys?: Set<string>;
  // Clicking the author avatar / name opens the inspector to that member's
  // detail sub-page. Passed in by V2Thread; only fires for agent authors.
  onAuthorClick?: (author: string) => void;
  /**
   * The root this bubble is being rendered UNDER, when it sits inside an
   * expanded thread rail. Undefined everywhere else, including for the same
   * message rendered flat in the channel.
   *
   * Only used to suppress a quote that would restate the context the rail
   * already provides — see the predicate at the quote block. Deliberately not
   * a boolean like `inThread`: the suppression has to compare the quote's
   * target to THIS root, and a boolean cannot express "the right root".
   */
  insideThreadRoot?: string;
  // Clicking a file pill routes to the inspector artifact preview by
  // ObjectStore filename (or originalName for static demo tokens).
  onOpenFile?: (fileName: string) => void;
  // Sets this message as the composer's reply target (reply threading —
  // backend replyToMessageId; agents already use it, this is the human side).
  onReply?: (message: V2Message) => void;
  // Starts or joins the message's thread without creating a reply edge. The
  // parent resolves an already-threaded message to its existing root before
  // aiming the composer, so this control never asks the server for nesting.
  onThread?: (message: V2Message) => void;
  // Notifies the transcript when a quote points at a row hidden behind a
  // thread fold. Repeating that quote after collapsing must be a fresh
  // navigation gesture even though the hash string is unchanged.
  onQuoteNavigate?: (messageId: string | number) => void;
  // F729: the thread's loaded message by id, so a hand-back card on this row
  // can preview a message it names. Passed only to rows with such a card.
  messageForId?: (messageId: string) => V2Message | null | undefined;
  // Consecutive-author grouping (craft audit finding 7): when the previous
  // message is the same author within the grouping window, the header row
  // (avatar / name / time) is suppressed and the row tightens. The avatar
  // column is kept as an empty grid cell so text stays aligned. Reply moves
  // to a hover affordance since the head row is gone.
  grouped?: boolean;
  // F655: agent user id -> its owner's name from the pod read, and whether the
  // viewer is that owner. An agent's head says whose agent it is; the viewer's
  // own agents, and agents the pod names no owner for, show nothing.
  agentOwners?: Map<string, { name: string; mine?: boolean }>;
}

interface ParsedFile {
  name: string;
  ext: string;
  size?: string;
  // Upload kind from the directive (image / document / data / office / archive);
  // images render as thumbnails, everything else as a chip.
  kind?: string;
  // Set when the pill came from an [[upload:...]] directive backed by a real
  // ObjectStore record. Click → mint signed URL → open. Plain [[file:...]]
  // pills (used by demo fixtures) leave this undefined and render as static.
  fileName?: string;
}

interface ParsedReaction {
  emoji: string;
  count: number;
}


// Match a markdown-ish file token: [[file:Name.ext]] or [[file:Name.ext|2.4 KB]].
// This is a v2-only convention so we can preview file pills until the backend
// Message model gains a real `attachments[]` field.
const FILE_TOKEN_RE = /\[\[file:([^\]|]+)(?:\|([^\]]+))?\]\]/g;
// Match a real upload directive emitted by the composer / agent SDK after a
// successful POST /api/uploads:
//   [[upload:<fileName>|<originalName>|<size>|<kind>]]
// fileName is the ObjectStore key (e.g. `1714678910-712345678.pdf`); the pill
// click handler exchanges it for a short-TTL signed URL via getSignedAttachmentUrl.
const UPLOAD_TOKEN_RE = /\[\[upload:([^\]|]+)\|([^\]|]+)\|([^\]|]+)(?:\|([^\]]+))?\]\]/g;
const formatBytes = (raw: string | number): string => {
  const n = typeof raw === 'number' ? raw : parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
};
// Match a v2 reactions token: [[reactions:👍 3, 💬 2, 🔥 1]]. Pure render —
// no write path tonight; the YC demo seed populates this from fixtures.
// Real reactions backend ships post-YC.
const REACTION_TOKEN_RE = /\[\[reactions:([^\]]+)\]\]/g;
const MARKDOWN_IMAGE_RE = /^!\[[^\]]*\]\(([^)]+)\)$/;
// Absolute image URLs and the instance-relative upload reference the legacy
// image send posted as bare content (`/api/uploads/<key>.png`).
// Code spans and fences are quoted grammar, not attachments or links: mask them
// while directives and URLs are rewritten, then put them back verbatim. Inside
// code a link's brackets show as text and break a command someone copies. As in
// markdown, a fence opens on a line of its own (indented inside a list) and runs to
// its closing line or the end of the message. Backticks anywhere else are a span
// on one line, so a stray ``` mid-sentence can't pair with a real fence below it.
const CODE_RE = /^[ \t]*(`{3,})[^`\n]*$[\s\S]*?(?:^[ \t]*\1`*[ \t]*$|(?![\s\S]))|```[^\n]*?```|``[^\n]*?``|`[^`\n]*`/gm;
const maskCode = (content: string): { masked: string; restore: (s: string) => string } => {
  const spans: string[] = [];
  const masked = content.replace(/\u0000/g, '').replace(CODE_RE, (span) => { spans.push(span); return `\u0000${spans.length - 1}\u0000`; });
  return { masked, restore: (s) => s.replace(/\u0000(\d+)\u0000/g, (_m, i) => spans[Number(i)]) };
};

// Bare http(s) URLs become markdown links. The match runs to the end of the URL,
// so `github.com/x` links whole. Trailing punctuation stays outside the link, and
// so does a closing paren the URL does not open. Brackets are escaped in the link
// text and percent-encoded in the destination, so a `]` or `(` in a URL cannot
// close the markdown link early and leave the URL as plain text.
// A PR URL that gets a card is replaced in the sentence by a short owner/repo#N
// link, so the sentence keeps its words and punctuation ("Review: o/r#12.") and
// the card below carries the detail. Removing the URL instead left stray
// separators behind ("Review: ." and "see  for it").
export const prUrlsToRefLinks = (text: string): string => {
  const { masked, restore } = maskCode(text);
  return restore(masked.replace(
    // A URL already inside link syntax (`[label](url)`, `<url>`, `[url]`) is left alone.
    /(?<![(<[])https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?=\b|$)/g,
    (_match, owner: string, repo: string, num: string) => (
      `[${owner}/${repo}#${num}](https://github.com/${owner}/${repo}/pull/${num})`
    ),
  ));
};

const LINK_DEST_ENCODE: Record<string, string> = { '(': '%28', ')': '%29', '[': '%5B', ']': '%5D', '\\': '%5C' };
// A link already written in markdown (`[text](url)`, an image too) keeps its own
// text and destination: a bare host inside its text must not start a second
// link there (F733).
// A label may run over a line break, as in CommonMark, but not a blank line,
// which ends the paragraph and so the link. A line break is LF, CRLF or CR,
// as in CommonMark, since a pasted message can keep CRLF. It also stops at another `[`,
// so each scan ends at the next bracket: a long message of unclosed `[`
// lines costs one pass, not one pass per line. A label with brackets inside
// stays unmasked, as it was before labels could span lines.
const MARKDOWN_LINK_RE = /!?\[(?:[^[\]\r\n]|(?:\r\n|\r|\n)(?![ \t]*[\r\n]))*\]\([^)\r\n]*\)/g;
// What counts as a bare link, and where it opens: utils/bareLinks.ts (F733),
// which also links `github.com/...` and `www.` hosts written without a scheme.
export const linkifyBareUrls = (text: string): string => {
  const { masked, restore } = maskCode(text);
  const written: string[] = [];
  // U+0001 marks a kept link, so a stray one in the text is dropped first.
  const unlinked = masked.replace(/\u0001/g, '')
    .replace(MARKDOWN_LINK_RE, (link) => { written.push(link); return `\u0001${written.length - 1}\u0001`; });
  const linked = unlinked.replace(bareLinkPattern({ markdown: true }), (raw) => {
    const { url, rest, href } = trimBareLink(raw);
    const label = url.replace(/[\\[\]]/g, '\\$&');
    const dest = href.replace(/[()[\]\\]/g, (c) => LINK_DEST_ENCODE[c]);
    return `[${label}](${dest})${rest}`;
  });
  return restore(linked.replace(/\u0001(\d+)\u0001/g, (_m, i) => written[Number(i)]));
};

const IMAGE_URL_RE = /^(?:https?:\/\/.+|\/api\/uploads\/[^\s]+)\.(png|jpe?g|gif|webp|svg)(\?.*)?$/i;

const parseFiles = (content: string): { stripped: string; files: ParsedFile[] } => {
  const files: ParsedFile[] = [];
  const { masked, restore } = maskCode(content);
  // Real uploads first — they carry a fileName and resolve to a signed URL on
  // click. Then static file tokens (demo fixtures, no backend reference).
  let working = masked.replace(UPLOAD_TOKEN_RE, (_match, rawFileName, rawOriginal, rawSize, rawKind) => {
    const fileName = String(rawFileName).trim();
    const name = String(rawOriginal).trim();
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : 'file';
    const kind = rawKind ? String(rawKind).trim() : undefined;
    files.push({ fileName, name, ext, kind, size: formatBytes(String(rawSize).trim()) || undefined });
    return '';
  });
  working = working.replace(FILE_TOKEN_RE, (_match, rawName, rawSize) => {
    const name = String(rawName).trim();
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : 'file';
    files.push({ name, ext, size: rawSize ? String(rawSize).trim() : undefined });
    return '';
  });
  return { stripped: restore(working).trim(), files };
};

const parseReactions = (content: string): { stripped: string; reactions: ParsedReaction[] } => {
  const reactions: ParsedReaction[] = [];
  const { masked, restore } = maskCode(content);
  const stripped = masked.replace(REACTION_TOKEN_RE, (_match, body) => {
    String(body).split(',').forEach((entry: string) => {
      const trimmed = entry.trim();
      if (!trimmed) return;
      // Accept "👍 3" or "👍3" — count is the trailing digits, emoji is the rest.
      const m = trimmed.match(/^(.*?)\s*(\d+)$/u);
      if (!m) return;
      const emoji = m[1].trim();
      const count = parseInt(m[2], 10);
      if (emoji && Number.isFinite(count) && count > 0) {
        reactions.push({ emoji, count });
      }
    });
    return '';
  }).trim();
  return { stripped: restore(stripped), reactions };
};

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

// A browser cannot send the bearer header on `<img src>`, so each thumbnail
// asks for the short-TTL signed URL (ADR-002 1b, cached per file) and falls
// back to the plain reference while the public-read GET still exists.
const SignedImage: React.FC<{ src: string; alt: string }> = ({ src, alt }) => {
  const [resolved, setResolved] = useState<string>(src);
  useEffect(() => {
    let active = true;
    if (!/\/api\/uploads\//.test(src)) return undefined;
    void getSignedAttachmentUrl(src).then((signed) => {
      const safeSigned = messageImageUrl(signed);
      if (active && safeSigned) setResolved(safeSigned);
    });
    return () => { active = false; };
  }, [src]);
  return <img src={resolved} alt={alt} loading="lazy" />;
};
const isImageFile = (file: ParsedFile): boolean => file.kind === 'image' || IMAGE_EXTS.has(file.ext);

// Direction C file chip: type badge as text on tint (never a colour), name, size.
// Click opens through the inspector when a handler is in scope, else mints the
// signed URL and opens in a tab.
const FileChip: React.FC<{
  file: ParsedFile;
  onOpenFile?: (fileName: string) => void;
}> = ({ file, onOpenFile }) => {
  const { t } = useTranslation();
  const inner = (
    <>
      <span className="v2-msg__chip-ext">{file.ext.slice(0, 4)}</span>
      <span className="v2-msg__chip-name">{file.name}</span>
      {file.size && <span className="v2-msg__chip-size">{file.size}</span>}
    </>
  );
  const handleClick = async (event: React.MouseEvent) => {
    event.preventDefault();
    if (onOpenFile) {
      onOpenFile(file.fileName || file.name);
      return;
    }
    if (!file.fileName) return;
    const signed = await getSignedAttachmentUrl(`/api/uploads/${file.fileName}`);
    if (signed) window.open(signed, '_blank', 'noopener,noreferrer');
  };
  if (!file.fileName && !onOpenFile) return <span className="v2-msg__chip">{inner}</span>;
  return (
    <button type="button" className="v2-msg__chip" onClick={handleClick} aria-label={t('podChat.attachment.open', { name: file.name })}>
      {inner}
    </button>
  );
};

// Code past six lines collapses in place; Show more expands it, Show less folds it.
const COLLAPSE_AFTER_LINES = 6;

// Copies the block's own text, so what lands in Terminal is what the agent wrote.
const V2CodeCopy: React.FC<{ text: string }> = ({ text }) => {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timeout = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timeout);
  }, [copied]);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const input = document.createElement('textarea');
        input.value = text;
        input.setAttribute('readonly', '');
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.appendChild(input);
        input.select();
        const accepted = document.execCommand('copy');
        document.body.removeChild(input);
        if (!accepted) throw new Error('Copy refused');
      }
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const label = t(copied ? 'common.copied' : 'podChat.copyCode');
  return (
    <button type="button" className="v2-msg__code-copy" aria-label={label} title={label} onClick={() => { void copy(); }}>
      <ShellGlyph name={copied ? 'check' : 'copy'} size={14} />
    </button>
  );
};

export const CollapsiblePre: React.FC<React.HTMLAttributes<HTMLPreElement>> = ({ children, ...props }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const text = React.Children.toArray(children).map((child) => {
    if (typeof child === 'string') return child;
    if (React.isValidElement(child)) {
      const inner = (child.props as { children?: React.ReactNode }).children;
      return React.Children.toArray(inner).filter((c) => typeof c === 'string').join('');
    }
    return '';
  }).join('');
  // Markdown ends every fence with a newline the agent didn't write.
  const raw = text.replace(/\n$/, '');
  const lines = raw.split('\n').length;
  const block = (
    <div className="v2-msg__code">
      <pre {...props}>{children}</pre>
      <V2CodeCopy text={raw} />
    </div>
  );
  if (lines <= COLLAPSE_AFTER_LINES) return block;
  return (
    <div className={`v2-msg__collapse${open ? ' v2-msg__collapse--open' : ' v2-msg__collapse--closed'}`}>
      {block}
      <button type="button" className="v2-msg__more" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? t('podChat.attachment.showLess') : t('podChat.attachment.showMore', { count: lines - COLLAPSE_AFTER_LINES })}
      </button>
    </div>
  );
};

// Agent prose past six lines (6 × 22px) folds in place; Show more expands it, Show less folds it.
// Only the fold is measured, so a short reply renders exactly as before. The measure only
// decides WHETHER it folds; the open and close motion is CSS sizing to auto, never a JS height.
const PROSE_COLLAPSE_PX = 132;
const ENDS_IN_QUESTION = /[?？]["'”’」』)）]*$/;
// Lowercase after a stop, or a known abbreviation before it, isn't a new sentence.
const SENTENCE_BREAK = /(?<=[.!?])(?<!\b(?:e\.g|i\.e|etc|vs|Dr|Mr|Mrs|Ms)\.)\s+(?=[^a-z])|(?<=[。！？])(?!["'”’」』）)])\s*/;
// A question this long keeps its end, which is the part the fold was hiding.
const CLOSING_MAX_CHARS = 240;
// The message's last sentence when it's a question, since that's often what the reader has to
// answer. Null when anything else comes after it, a code block for one.
const closingQuestion = (el: HTMLElement): string | null => {
  const blocks = el.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6');
  const last = blocks[blocks.length - 1]?.textContent?.trim();
  if (!last || !ENDS_IN_QUESTION.test(last) || !el.textContent?.trim().endsWith(last)) return null;
  const sentence = last.split(SENTENCE_BREAK).filter(Boolean).pop() ?? last;
  return sentence.length > CLOSING_MAX_CHARS ? `…${sentence.slice(-CLOSING_MAX_CHARS).trimStart()}` : sentence;
};
export const CollapsibleProse: React.FC<{ collapsible: boolean; children: React.ReactNode }> = ({ collapsible, children }) => {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (collapsible && ref.current) setClosing(closingQuestion(ref.current));
  }, [collapsible, children]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!collapsible || !el) return undefined;
    const measure = () => setOverflows(el.scrollHeight > PROSE_COLLAPSE_PX + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [collapsible]);
  const folded = overflows && !open;
  if (!collapsible) return <>{children}</>;
  return (
    <>
      {/* Focus reaching a link below the fold opens the message, so the hidden link is never focused blind. */}
      <div
        ref={ref}
        className={`v2-msg__prose${overflows ? ' v2-msg__prose--fold' : ''}${folded ? ' v2-msg__prose--closed' : ''}`}
        onFocus={(event) => {
          if (!folded) return;
          setOpen(true);
          // The link is still clipped until the message re-lays out, so scroll it in once the open frame has painted.
          const target = event.target as HTMLElement;
          requestAnimationFrame(() => target.scrollIntoView?.({ block: 'nearest' }));
        }}
      >
        {children}
      </div>
      {/* The full text stays in the fold above, so this copy is hidden from screen readers. */}
      {folded && closing && <p className="v2-msg__closing" aria-hidden="true">{closing}</p>}
      {overflows && (
        <button type="button" className="v2-msg__showmore" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 9 6 6 6-6" />
          </svg>
          <span>{open ? t('podChat.longMessage.showLess') : t('podChat.longMessage.showMore')}</span>
        </button>
      )}
    </>
  );
};

// A quoted upload renders as a file glyph and its name. The glyph is
// aria-hidden; the name carries the meaning.
const QUOTE_FILE_OPEN = '\u0001';
const QUOTE_FILE_CLOSE = '\u0002';
// Collapse each upload directive to its file name, fenced by two control
// characters so renderQuoteText can put a file glyph (an SVG, never an emoji)
// in front of it after the 240-char cut.
const quoteTextOf = (raw: unknown): string => String(raw)
  .replace(/[\u0001\u0002]/g, '')
  .replace(/\[\[upload:[^\]|]+\|([^\]|]+)\|[^\]]+\]\]/g, `${QUOTE_FILE_OPEN}$1${QUOTE_FILE_CLOSE}`);

function renderQuoteText(text: string): React.ReactNode {
  if (!text.includes(QUOTE_FILE_OPEN)) return text;
  // User text is stripped of both markers before they are inserted, so every marker here is ours.
  // A cut that lands right after an opening marker leaves an empty name: render nothing for it.
  return text.split(/\u0001([^\u0002]*)\u0002?/).map((part, index) => {
    if (index % 2 === 0) return part;
    if (!part) return null;
    return <span key={index} className="v2-msg__quote-file"><ShellGlyph name="file" size={12} />{part}</span>;
  });
}

// Match the §3.8 agent-dm-created announcement posted by commonly-bot:
//   "🤝 Pixel and codex started a DM — [view](/v2/pods/<id>)"
// The full message body is the line above; capture the headline text and the
// target pod id so we can render a card with a router-aware navigation
// button instead of the raw markdown link (which would `target="_blank"` and
// pop a new tab — wrong for in-app navigation).
const AGENT_DM_EVENT_RE = /^🤝\s+(.+?)\s+—\s+\[view\]\(\/v2\/pods\/([a-f0-9]{24})\)\s*$/i;

const parseAgentDmEvent = (content: string | undefined): { headline: string; targetPodId: string } | null => {
  if (!content) return null;
  const match = content.trim().match(AGENT_DM_EVENT_RE);
  if (!match) return null;
  return { headline: match[1], targetPodId: match[2] };
};

const MAX_REACTION_CHIPS = 6;
const LONG_PRESS_MS = 500;

// Jump to a message already in the transcript and mark it landed for a beat.
export const landOnMessage = (id: string | number | null | undefined): boolean => {
  if (id === null || id === undefined) return false;
  let el = typeof document !== 'undefined' ? document.getElementById(`message-${id}`) : null;
  if (!el && typeof document !== 'undefined') {
    const target = String(id);
    el = Array.from(document.querySelectorAll<HTMLElement>('[data-source-message-id]'))
      .find((candidate) => candidate.dataset.sourceMessageId === target) || null;
  }
  if (!el) return false;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  // The landed row is the keyboard target as well as the visual target. Keep
  // focus from changing the scroll position a second time after smooth scroll.
  if (typeof (el as HTMLElement).focus === 'function') {
    (el as HTMLElement).focus({ preventScroll: true });
  }
  el.classList.add('v2-msg--landed');
  window.setTimeout(() => el.classList.remove('v2-msg--landed'), 2000);
  return true;
};

// A live arrival enters once, when its row first mounts. The window keeps a
// row that remounts later (a root gaining its first reply moves into a thread
// block, a collapsed thread opens) from playing the motion a second time.
export const LIVE_ENTER_WINDOW_MS = 1000;
const arrivedJustNow = (message: V2Message): boolean => (
  typeof message.liveArrivedAt === 'number' && Date.now() - message.liveArrivedAt < LIVE_ENTER_WINDOW_MS
);

const V2MessageRow: React.FC<V2MessageRowProps> = ({ message, introConnectedNow = false, sourceMessageId, decision, onDecisionRuled, isDecisionRuling = false, isLead, agentDisplayNames, ownerConnectLinks, ownedAgentKeys, agentTags, agentAuthorKeys, onAuthorClick, onOpenFile, onReply, onThread, onQuoteNavigate, messageForId, grouped, insideThreadRoot, agentOwners }) => {
  const { currentUser } = useAuth();
  // Decided at mount and never again, so a re-render or a refetch that drops
  // the flag cannot replay the enter.
  const [enters] = useState(() => arrivedJustNow(message));
  const enterClass = enters ? ' v2-msg--enter' : '';
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const api = useV2Api();
  // Picker state per message. Open via "+ react"; close on first click
  // (no need for outside-click handling — the picker hides after action).
  const [pickerOpen, setPickerOpen] = useState(false);
  // Touch reveal (2026-08-23): on hoverless devices the action cluster
  // must NOT sit on every message by default — that is chrome over content.
  // A tap on the message reveals it (CSS shows .v2-msg--reveal only inside
  // the hover:none media block); a second tap or the picker closing hides
  // it again. Desktop hover behavior is untouched — the class is inert
  // wherever hover exists.
  const [actionsRevealed, setActionsRevealed] = useState(false);
  const [reactionsExpanded, setReactionsExpanded] = useState(false);
  const pressTimer = useRef<number | null>(null);
  const isHoverless = () => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(hover: none)').matches;
  // Direction C at 390: a long-press (~500ms) reveals the strip inline under
  // the body; a tap elsewhere dismisses it. Desktop hover is untouched.
  // The pointer-up that ends a long-press still delivers a click on most
  // touch stacks; without this latch that click would hide the strip the
  // same instant the press revealed it (walk-2b, 390).
  const pressRevealedRef = useRef(false);
  const onPressStart = () => {
    if (!isHoverless()) return;
    pressRevealedRef.current = false;
    pressTimer.current = window.setTimeout(() => {
      setActionsRevealed(true);
      pressRevealedRef.current = true;
      pressTimer.current = null;
    }, LONG_PRESS_MS);
  };
  const onPressEnd = () => {
    if (pressTimer.current !== null) { window.clearTimeout(pressTimer.current); pressTimer.current = null; }
  };
  const onBubbleTap = () => {
    if (!isHoverless()) return;
    if (pressRevealedRef.current) { pressRevealedRef.current = false; return; }
    if (actionsRevealed) { setActionsRevealed(false); setPickerOpen(false); }
  };
  // A revealed strip closes on a tap anywhere outside this message, and once
  // one of its actions has run. Before, only a second tap on the same message
  // hid it, so a strip stayed over the chat after a reply or a scroll away.
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!actionsRevealed) return undefined;
    const dismiss = (event: PointerEvent) => {
      if (rowRef.current && event.target instanceof Node && rowRef.current.contains(event.target)) return;
      setActionsRevealed(false);
      setPickerOpen(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [actionsRevealed]);
  const closeStripAfter = <A extends unknown[]>(action?: (...args: A) => void) => (
    action ? (...args: A) => { setActionsRevealed(false); setPickerOpen(false); action(...args); } : undefined
  );
  // Surface why a reaction failed instead of swallowing it. Before this, a
  // rejected reaction (bad emoji 400, non-member 403, rate-limit 429) did
  // nothing visible — which made the ❤️-validation bug read as "reactions
  // don't work / can't add more than one" (2026-07-24).
  const [reactionError, setReactionError] = useState<string | null>(null);
  // Thumbnail → lightbox, per row; the index is into this row's own images.
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const rawUsername = message.user?.username || 'Unknown';
  const overriddenDisplay = agentDisplayNames?.get(rawUsername);
  // `user.displayName` is only set on a row the client builds (the ruling
  // stand-in, F645), so `username` stays a handle for the handle-keyed maps.
  // F645: the pod's label for this author, used after the explicit names
  // above. Never the runtime name. The author line and a decision card's
  // asker both read this one `author`; `rawUsername` stays the identity key.
  const mentionLabels = useMentionLabels();
  // A label that is only this handle in another case adds nothing; the row's
  // own spelling stands.
  const podLabel = mentionLabels.get(rawUsername.toLowerCase());
  const knownLabel = podLabel && podLabel.toLowerCase() !== rawUsername.toLowerCase() ? podLabel : undefined;
  const author = overriddenDisplay || message.user?.displayName || knownLabel || rawUsername;
  // Click is gated by agentAuthorKeys — backend may serve either raw username
  // or displayName on `message.user.username`, and the v2 set covers both.
  const isClickable = !!onAuthorClick && !!agentAuthorKeys?.has(rawUsername.toLowerCase());
  const runtimeTag = agentTags?.get(rawUsername.toLowerCase()) || agentTags?.get(author.toLowerCase());
  const handleAuthorClick = isClickable ? () => onAuthorClick?.(rawUsername) : undefined;
  // A human author opens their profile page. Agents keep the inspector path
  // above; only a row that is positively a human (isBot === false) with a real
  // user id qualifies, so synthetic rows (a decision ruling, kernel lines) stay
  // plain text.
  const humanProfileId = !isClickable
    && message.user?.isBot === false
    && message.author_kind !== 'kernel'
    && typeof message.user_id === 'string'
    && /^[a-f0-9]{24}$/i.test(message.user_id)
    ? message.user_id
    : null;
  const openHumanProfile = humanProfileId
    ? (event: React.MouseEvent) => { event.stopPropagation(); navigate(`/v2/profile/${humanProfileId}`); }
    : undefined;
  const humanProfileLabel = humanProfileId ? t('profile.viewProfile', { name: author }) : undefined;
  const time = formatRelativeTime(message.created_at);
  // F655: whose agent this is. Only on an agent's own words: never a person's
  // row, a kernel line or a system line, and never the viewer's own agent.
  const isSystemRow = message.message_type === 'system' || message.messageType === 'system';
  const agentOwner = message.user?.isBot === true && message.author_kind !== 'kernel' && !isSystemRow
    ? agentOwners?.get(String(message.user_id || ''))
    : undefined;
  // One translatable string, so the translator keeps the word order; only the
  // owner's name may be cut, and the suffix stays whole. The name is the
  // owner's own text, so it goes in as the component's child, never through
  // `values`: Trans parses a filled string for tags, and the app turns escaping
  // off (transNames.test.tsx holds every Trans to this).
  const ownerByline = agentOwner?.name && !agentOwner.mine ? (
    <Trans
      i18nKey="podChat.agentOwner"
      components={{
        name: <span className="v2-msg__owner-name">{agentOwner.name}</span>,
        suffix: <span className="v2-msg__owner-suffix" />,
      }}
    />
  ) : null;

  // Land on a message when it is loaded; otherwise set the hash so the thread
  // pages back until it is (V2Thread's landing effect).
  const openMessage = (id: string | number | null | undefined) => {
    if (landOnMessage(id) || id === undefined || id === null || typeof window === 'undefined') return;
    window.location.hash = `#message-${id}`;
    onQuoteNavigate?.(id);
  };

  // Kernel system actions have a structured payload and no message actions,
  // avatar, reply affordance or mention semantics. Legacy system messages
  // continue through the existing renderer below.
  if ((message.message_type === 'system' || message.messageType === 'system')
      && message.payload?.kind === 'system-action'
      && message.payload.action === 'task-claimed') {
    const actorLabel = overriddenDisplay || message.payload.actorName || author;
    return (
      <div id={`message-${message.id}`} className={`v2-system-action-line${enterClass}`}>
        <V2Avatar
          name={actorLabel}
          src={message.user?.profile_picture || undefined}
          size="sm"
          tone="flat"
          kind={message.user?.isBot === false ? 'human' : 'agent'}
          seed={message.user_id || undefined}
        />
        <span className="v2-system-action-line__name">{actorLabel}</span>
        <span className="v2-system-action-line__action">
          <span className="v2-system-action-line__verb">{t('podChat.systemActions.taskClaimedVerb')}</span>
          <span className="v2-system-action-line__object" title={message.payload.taskId || ''}>{message.payload.taskId || ''}</span>
        </span>
        {time && <time dateTime={message.created_at}>{time}</time>}
      </div>
    );
  }

  // A line the kernel posts for an agent that can't answer. It reads from the
  // action, so it follows the app language, and it wraps: a person has to read it.
  const noticeKey = (message.message_type === 'system' || message.messageType === 'system')
    && message.payload?.kind === 'system-action'
    ? SYSTEM_NOTICE_KEYS[message.payload.action as string] : undefined;
  if (noticeKey) {
    const actorLabel = overriddenDisplay || message.payload?.actorName || author;
    // F339: the notice ended "Its owner can connect it" for the owner too, with
    // no way to, and new people left on it.
    const ownerConnectLink = noticeKey === 'agentNotConnected' && typeof message.payload?.agentKey === 'string'
      ? ownerConnectLinks?.get(normalizeAgentKey(message.payload.agentKey)) : undefined;
    const newKeyLink = noticeKey === 'agentNeedsNewKey' ? newKeyLinkFor(message.payload, ownedAgentKeys) : '';
    // F856: this line comes a day after its message, which is far up the page by then.
    const gaveUpOn = noticeKey === 'wakeGaveUp' ? message.replyTo?.id ?? message.reply_to_message_id : null;
    let textKey = `podChat.systemActions.${noticeKey}`;
    if (noticeKey === 'agentNotConnected' && message.payload?.mcpOnly) textKey = 'podChat.systemActions.agentMcpOnly';
    // F844: a computer starts a placed agent by itself, so nobody is told to connect it.
    if (noticeKey === 'agentNotConnected' && message.payload?.placed) textKey = 'podChat.podAgentLiveness.notConnected';
    if (noticeKey === 'agentTurnNotStarted' && message.payload?.tooLong) textKey = 'podChat.systemActions.agentTurnTooLong';
    // F837: in an open pod an agent on an API key refuses too, so that line names both.
    if (noticeKey === 'requestNotTaken' && message.payload?.open) textKey = 'podChat.systemActions.requestNotTakenOpen';
    // F849: about two agents, every agent here, or two agents in their own private chat.
    if (noticeKey === 'agentsWaiting' && message.payload?.scope === 'pod') textKey = 'podChat.systemActions.agentsWaitingPod';
    if (noticeKey === 'agentsWaiting' && message.payload?.scope === 'private-chat') textKey = 'podChat.systemActions.agentsWaitingPrivate';
    const openPods = noticeKey === 'agentUnsandboxedPod'
      ? unsandboxedLine(message.payload, t, i18n.resolvedLanguage || i18n.language || 'en') : null;
    if (openPods) textKey = openPods.textKey;
    return (
      <div id={`message-${message.id}`} className={`v2-system-action-line v2-system-action-line--notice${enterClass}`}>
        <V2Avatar
          name={actorLabel}
          src={message.user?.profile_picture || undefined}
          size="sm"
          tone="flat"
          // The decline line is the owner's, a person; the gave-up line stands beside
          // its message's author; an ended connection is no agent either. The others
          // speak for an agent.
          kind={['runRequestDeclined', 'connectionEnded', 'ingestTokenEnded', 'chatTokenEnded', 'feedTokenEnded', 'botIdEnded',
            'appInstallEnded', 'inviteLinksEnded'].includes(noticeKey)
            || (noticeKey === 'wakeGaveUp' && message.user?.isBot === false) ? 'human' : 'agent'}
          seed={message.user_id || undefined}
        />
        <span className="v2-system-action-line__notice">
          {ownerConnectLink ? (
            <>
              {t('podChat.systemActions.agentNotConnectedOwner', { name: actorLabel })}
              {' '}
              <Link className="v2-system-action-line__link" to={ownerConnectLink}>{t('agentConnection.connect')}</Link>
            </>
          ) : t(textKey, {
            name: actorLabel,
            agentName: actorLabel,
            // F449: the decline line names who asked and the agent too.
            requester: message.payload?.requesterName || '',
            agent: message.payload?.agentLabel || '',
            // F837: the agent that asked, and whose login refused it.
            asker: message.payload?.askerName || '',
            owner: message.payload?.ownerName || t('podChat.systemActions.requestNotTakenOwner'),
            pods: POD_LIST,
          }).replace(POD_LIST, () => openPods?.pods || '')}
          {noticeKey === 'agentTurnNotStarted' && message.payload?.updateCommand && (
            <>
              {t('agentCard.sentenceGap')}
              <Trans
                i18nKey="podChat.systemActions.agentTurnUpdate"
                components={{ cmd: <code>{message.payload.updateCommand}</code>, flag: <code>--unsandboxed</code> }}
              />
            </>
          )}
          {newKeyLink && (
            <>
              {' '}
              <Link className="v2-system-action-line__link" to={newKeyLink}>{t('podChat.systemActions.agentNeedsNewKeyLink')}</Link>
            </>
          )}
          {gaveUpOn && (
            <>
              {' '}
              <a
                className="v2-system-action-line__link"
                href={`#message-${gaveUpOn}`}
                onClick={(event) => { event.preventDefault(); openMessage(gaveUpOn); }}
              >
                {t('activity.decision.handBack.openMessage')}
              </a>
            </>
          )}
        </span>
        {time && <time dateTime={message.created_at}>{time}</time>}
      </div>
    );
  }

  if (decision) {
    // F729: a hand-back's changed message reads as the thread's own quote of
    // it: its author by the same labels as an author line, and a click lands
    // on it the way a reply's quote does, paging back when it isn't loaded.
    const messageLinks: V2HandBackMessageLinks | undefined = messageForId ? {
      messagePreview: (id) => {
        const target = messageForId(id);
        const text = target?.content ? quoteTextOf(target.content).trim() : '';
        if (!target || !text) return null;
        const handle = target.user?.username || '';
        const label = mentionLabels.get(handle.toLowerCase());
        return {
          author: agentDisplayNames?.get(handle) || target.user?.displayName
            || (label && label.toLowerCase() !== handle.toLowerCase() ? label : '') || handle
            || t('podChat.quote.earlier'),
          text: renderQuoteText(text.slice(0, 240)),
        };
      },
      onOpenMessage: openMessage,
    } : undefined;
    return (
      <div id={`message-${message.id}`} data-source-message-id={sourceMessageId != null ? String(sourceMessageId) : undefined} tabIndex={-1} className={`v2-message-row v2-message-row--decision${enterClass}`}>
        <V2DecisionCard
          // The card names its asker exactly as its author line does. The
          // decision row's actorName is the install's agentName, which can be
          // the runtime, so it is never used.
          decision={{ ...decision, actorName: author }}
          onRuled={onDecisionRuled}
          messageLinks={messageLinks}
        />
      </div>
    );
  }

  // ADR-020 D3: payload-driven components render from structure, not
  // content regex — the first message class where `payload` is the truth
  // and `content` is only the plain-text fallback for legacy surfaces.
  // The delegated cards below carry the standard message-<id> anchor in a
  // wrapper, so landOnMessage (a Threads row, a Needs-you link) can reach a
  // card that roots a thread.
  if (message.payload?.kind === 'approval-card') {
    return <><div id={`message-${message.id}`} tabIndex={-1} className={enters ? 'v2-msg--enter' : undefined}><V2ApprovalCard message={message} authorLabel={author} time={time} /></div><V2RunTraceLink podId={message.payload?.runPodId || message.pod_id} runId={message.payload?.runId} /></>;
  }
  if (message.payload?.kind === 'byo-handoff') {
    return <><div id={`message-${message.id}`} tabIndex={-1} className={enters ? 'v2-msg--enter' : undefined}><V2BYOHandoffCard message={message} authorLabel={author} time={time} /></div><V2RunTraceLink podId={message.payload?.runPodId || message.pod_id} runId={message.payload?.runId} /></>;
  }
  if (message.payload?.kind === 'ui') {
    return <CardRenderBoundary key={message.id} fallback={<div id={`message-${message.id}`} tabIndex={-1} className="v2-msg__content">{message.content}</div>}><Suspense fallback={<div id={`message-${message.id}`} tabIndex={-1} className="v2-msg__content">{message.content}</div>}><V2UICard message={message} authorLabel={author} time={time} /></Suspense></CardRenderBoundary>;
  }
  if (message.payload?.kind === 'gig-card') {
    return <><div id={`message-${message.id}`} tabIndex={-1} className={enters ? 'v2-msg--enter' : undefined}><V2GigCard message={message} time={time} /></div><V2RunTraceLink podId={message.payload?.runPodId || message.pod_id} runId={message.payload?.runId} /></>;
  }

  // §3.8 system event card. Detected by content shape (commonly-bot only
  // posts this exact form), so we don't depend on a metadata column the PG
  // messages table doesn't have. Render a chrome-light card with a
  // router-aware "Open conversation" button — never a new tab.
  const dmEvent = parseAgentDmEvent(message.content);
  if (dmEvent) {
    return (
      <div className={`v2-msg v2-msg--system${enterClass}`}>
        <div className="v2-syscard v2-syscard--action">
          <div className="v2-syscard__icon" aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M23 21v-2a4 4 0 00-3-3.87" />
              <path d="M16 3.13a4 4 0 010 7.75" />
            </svg>
          </div>
          <div className="v2-syscard__body">
            <div className="v2-syscard__headline">{dmEvent.headline}</div>
            {time && <div className="v2-syscard__time">{time}</div>}
          </div>
          <button
            type="button"
            className="v2-syscard__cta"
            onClick={() => navigate(`/v2/pods/${dmEvent.targetPodId}`)}
          >
            Open conversation
          </button>
        </div>
      </div>
    );
  }

  // Two-pass parse: reactions first (they live anywhere in the body), then
  // files. Order matters — files leave a trimmed body that we then read for
  // image rendering.
  // A platform stop line reads in the app's language (F704); anything else, or
  // a line the app has no words for, shows the stored content.
  const { stripped: noReactions, reactions } = parseReactions(kernelLineText(message) ?? (message.content || ''));
  const { stripped: afterFiles, files } = parseFiles(noReactions);
  const markdownImage = afterFiles.match(MARKDOWN_IMAGE_RE)?.[1];
  const rawImageUrl = message.message_type === 'image' || message.messageType === 'image' || IMAGE_URL_RE.test(afterFiles)
    ? afterFiles
    : markdownImage;
  // Upload responses use instance-portable `/api/uploads/...` references.
  // Resolve them against the configured API origin at render time so the
  // browser never requests image bytes from the frontend host.
  const imageUrl = messageImageUrl(rawImageUrl);
  const externalBareImage = rawImageUrl && !imageUrl && !markdownImage && /^https?:\/\//i.test(afterFiles)
    ? afterFiles : null;
  // Direction C: every image attached to the message is a 156×104 thumbnail in
  // one gallery row; other uploads are chips. Uploaded images resolve to the
  // same `/api/uploads/<key>` reference the legacy image path already uses.
  const imageFiles = files.filter(isImageFile);
  const otherFiles = files.filter((file) => !isImageFile(file));
  const galleryImages: V2LightboxImage[] = [
    ...(imageUrl ? [{ src: imageUrl, name: t('podChat.attachment.image') }] : []),
    ...imageFiles.filter((file) => file.fileName).flatMap((file) => {
      const src = messageImageUrl(`/api/uploads/${file.fileName}`);
      return src ? [{ src, name: file.name }] : [];
    }),
  ];

  // GitHub PR URL detection — if the message body contains a `pull/<n>` URL,
  // we render an inline preview card below the text. Card fetch is lazy +
  // memoized at module scope; one fetch per (owner, repo, number) per session.
  // The bare URL is stripped from the rendered text so we don't double-show
  // "URL as text + URL as card".
  const prRefs = imageUrl ? [] : parseGithubPrUrls(afterFiles);
  let stripped = afterFiles;
  if (prRefs.length > 0) {
    stripped = prUrlsToRefLinks(afterFiles).trim();
  }
  // Auto-linkify bare http(s) URLs that aren't already inside markdown link
  // syntax. Without this, agents posting raw URLs render as plain text and
  // the user can't click them.
  if (stripped && !externalBareImage) {
    stripped = linkifyBareUrls(stripped);
  }

  // Highlight messages that @-mention the current user. Word-boundary so
  // `@foo` doesn't match `@foobar`. Skip for self-authored messages — no
  // value highlighting your own outgoing message.
  const meUsername = currentUser?.username?.toLowerCase();
  const isSelfAuthored = meUsername === rawUsername.toLowerCase();
  const mentionsMe = !isSelfAuthored
    && !!meUsername
    && new RegExp(`@${meUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(stripped);

  // --- reactions state, hoisted from the render tail so the hover cluster
  // owns the trigger while the chips row keeps rendering below the text ---
  const liveReactions = message.reactions;
  const hasLive = Array.isArray(liveReactions);
  const reactMessageId = String(message.id || '');
  const canInteract = !!(hasLive && reactMessageId && /^\d+$/.test(reactMessageId));
  const renderList: V2RenderedReaction[] = hasLive
    ? liveReactions!
    : reactions.map((r) => ({ emoji: r.emoji, count: r.count, mine: false }));
  const toggleReaction = async (emoji: string, mine: boolean) => {
    if (!canInteract) return;
    try {
      if (mine) {
        await api.del(`/api/messages/${reactMessageId}/reactions/${encodeURIComponent(emoji)}`);
      } else {
        await api.post(`/api/messages/${reactMessageId}/reactions`, { emoji });
      }
      // Optimistic update is unnecessary — the socket `messageReaction`
      // event from the backend updates the message list in place.
    } catch (err) {
      const e = err as { response?: { status?: number; data?: { msg?: string; error?: string } } };
      const status = e.response?.status;
      const serverMsg = e.response?.data?.msg || e.response?.data?.error;
      setReactionError(
        serverMsg
        || (status === 403 ? "You're not a member of this pod." : '')
        || (status === 429 ? 'Too many reactions — give it a moment.' : '')
        || 'Could not add that reaction.',
      );
      window.setTimeout(() => setReactionError(null), 4000);
      // eslint-disable-next-line no-console
      console.warn('[reactions] toggle failed:', (err as Error).message);
    } finally {
      setPickerOpen(false);
    }
  };

  return (
    <div
      ref={rowRef}
      id={`message-${message.id}`}
      data-source-message-id={sourceMessageId != null ? String(sourceMessageId) : undefined}
      tabIndex={-1}
      data-testid={isDecisionRuling ? 'decision-ruling-row' : undefined}
      className={`v2-msg v2-message-row${mentionsMe ? ' v2-msg--mention' : ''}${grouped ? ' v2-msg--grouped' : ''}${actionsRevealed ? ' v2-msg--reveal' : ''}${runtimeTag ? ' v2-msg--agent' : ''}${enterClass}`}
      onClick={onBubbleTap}
      onPointerDown={onPressStart}
      onPointerUp={onPressEnd}
      onPointerLeave={onPressEnd}
      onPointerCancel={onPressEnd}
    >
      {grouped ? (
        <div className="v2-msg__avatar-ghost" aria-hidden="true" />
      ) : isClickable ? (
        <button
          type="button"
          className="v2-msg__avatar-btn"
          onClick={handleAuthorClick}
          aria-label={`Open ${author} details`}
        >
          <V2Avatar
            name={author}
            src={message.user?.profile_picture || undefined}
            size={insideThreadRoot ? 'sm' : 'md'}
            tone="flat"
            kind={typeof message.user?.isBot === 'boolean' ? (message.user.isBot ? 'agent' : 'human') : undefined}
            seed={message.user_id || undefined}
          />
        </button>
      ) : humanProfileId ? (
        <button
          type="button"
          className="v2-msg__avatar-btn"
          onClick={openHumanProfile}
          aria-label={humanProfileLabel}
        >
          <V2Avatar
            name={author}
            src={message.user?.profile_picture || undefined}
            size={insideThreadRoot ? 'sm' : 'md'}
            tone="flat"
            kind="human"
            seed={message.user_id || undefined}
          />
        </button>
      ) : (
        <V2Avatar
          name={author}
          src={message.user?.profile_picture || undefined}
          size={insideThreadRoot ? 'sm' : 'md'}
          tone="flat"
          kind={typeof message.user?.isBot === 'boolean' ? (message.user.isBot ? 'agent' : 'human') : undefined}
          seed={message.user_id || undefined}
        />
      )}
      <V2MessageActions
        message={message}
        author={author}
        onReply={closeStripAfter(onReply)}
        onThread={closeStripAfter(onThread)}
        canInteract={canInteract}
        pickerOpen={pickerOpen}
        reactions={renderList}
        onTogglePicker={() => setPickerOpen((open) => !open)}
        onToggleReaction={closeStripAfter(toggleReaction)}
      />
      <div className="v2-msg__body">
        {!grouped && (
        <div className="v2-msg__head">
          {isClickable ? (
            <button type="button" className="v2-msg__author-btn" onClick={handleAuthorClick}>
              {author}
            </button>
          ) : humanProfileId ? (
            <button type="button" className="v2-msg__author-btn" onClick={openHumanProfile} aria-label={humanProfileLabel}>
              {author}
            </button>
          ) : (
            <span className="v2-msg__author">{author}</span>
          )}
          {message.author_kind === 'kernel' && (
            <span className="v2-msg__author-kind" aria-label="Commonly system message">Commonly</span>
          )}
          {ownerByline && <span className="v2-msg__owner">{ownerByline}</span>}
          {isLead && <span className="v2-msg__lead-badge">{t('podChat.leadBadge')}</span>}
          {runtimeTag && <span className="v2-msg__tag">{runtimeTag}</span>}
          {time && <span className="v2-msg__time">{time}</span>}
          {isDecisionRuling && <span className="v2-msg__ruled">· {t('activity.decision.ruledShort')}</span>}
        </div>
        )}
        {grouped && time && <span className="v2-msg__gutter-time" aria-hidden="true">{time}</span>}
        {(() => {
          // Quoted context for replies. POST responses carry a normalized
          // `replyTo` object; list rows may carry raw reply_* columns instead.
          const rawQuote = message.replyTo?.content ?? message.reply_content;
          const quoteContent = rawQuote ? quoteTextOf(rawQuote) : rawQuote;
          const quoteAuthor = message.replyTo?.username ?? message.reply_username;
          if (!quoteContent) return null;

          // Suppress the quote IFF it points at the root of the rail we are
          // already inside (ruling constraint 5). Both halves are
          // required and neither is sufficient:
          //
          //   - inside a rail, quoting SOMEONE ELSE in the thread  -> show.
          //     That is a reply-to-person and the quote is the only thing
          //     naming who.
          //   - quoting the root but rendered FLAT in the channel   -> show.
          //     There is no rail supplying the context, so removing the quote
          //     would strand the reply.
          //
          // The failure mode of getting this wrong is asymmetric: showing a
          // redundant quote is visual noise, hiding a needed one loses the
          // only pointer to what a message answers.
          const quoteTargetId = message.replyTo?.id ?? message.reply_msg_id;
          const quotesTheRailRoot = insideThreadRoot !== undefined
            && quoteTargetId !== undefined
            && quoteTargetId !== null
            && String(quoteTargetId) === String(insideThreadRoot);
          if (quotesTheRailRoot) return null;
          const jump = () => openMessage(quoteTargetId as string | number | null | undefined);
          return (
            <div
              className="v2-msg__quote"
              role={quoteTargetId ? 'link' : undefined}
              tabIndex={quoteTargetId ? 0 : undefined}
              onClick={(event) => { event.stopPropagation(); jump(); }}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); jump(); } }}
            >
              <span className="v2-msg__quote-author">{quoteAuthor || t('podChat.quote.earlier')}</span>
              <span className="v2-msg__quote-text">{renderQuoteText(String(quoteContent).slice(0, 240))}</span>
            </div>
          );
        })()}
        {!imageUrl && stripped && (
          <CollapsibleProse collapsible={message.user?.isBot === true}>
            <div className="v2-msg__content">
              {externalBareImage
                ? <a href={externalBareImage} target="_blank" rel="noopener noreferrer">{externalBareImage}</a>
                : <ReactMarkdown components={messageMarkdownComponents}>{stripped}</ReactMarkdown>}
            </div>
          </CollapsibleProse>
        )}
        {/* F509: the join note says nothing runs the agent and never updates.
            Once the pod sees it listening, say so under the note itself. */}
        {introConnectedNow && (
          <div className="v2-msg__sender-notice" role="status" data-testid="intro-connected-now">
            {t('podChat.introConnectedNow', { name: author })}
          </div>
        )}
        {message.mentionNotices?.map((notice) => (
          <div className="v2-msg__sender-notice" role="status" key={`${notice.code}:${notice.handle}`}>
            {notice.code === 'MENTION_UNDELIVERED' ? t('podChat.mentionUndelivered', { handle: notice.handle })
              : notice.pods?.length ? <>
              {t('podChat.mentionNotInPodWithPods', { handle: notice.handle })}{' '}
              {notice.pods.map((pod, index) => <React.Fragment key={pod.id}>
                {index > 0 ? ', ' : ''}<Link to={`/v2/pods/${encodeURIComponent(pod.id)}`}>{pod.name}</Link>
              </React.Fragment>)}
            </> : t('podChat.mentionNotInPod', { handle: notice.handle })}
          </div>
        ))}
        {message.deliveryNotice && (
          <div className="v2-msg__sender-notice" role="status">{t('podChat.agentsNotToldYet')}</div>
        )}
        {galleryImages.length > 0 && (
          <div className="v2-msg__thumbs">
            {galleryImages.map((image, idx) => (
              <button
                key={`${image.src}-${idx}`}
                type="button"
                className="v2-msg__thumb"
                onClick={(event) => { event.stopPropagation(); setLightboxIndex(idx); }}
                aria-label={t('podChat.attachment.open', { name: image.name })}
              >
                <SignedImage src={image.src} alt={image.name} />
                <span className="v2-msg__thumb-name" aria-hidden="true">{image.name}</span>
              </button>
            ))}
          </div>
        )}
        {lightboxIndex !== null && galleryImages.length > 0 && (
          <V2Lightbox images={galleryImages} index={lightboxIndex} onClose={() => setLightboxIndex(null)} />
        )}
        {otherFiles.length > 0 && (
          <div className="v2-msg__chips">
            {otherFiles.map((file, idx) => (
              <FileChip key={`${file.name}-${idx}`} file={file} onOpenFile={onOpenFile} />
            ))}
          </div>
        )}
        {prRefs.map((pr) => (
          <V2GithubPrCard
            key={`${pr.owner}/${pr.repo}#${pr.number}`}
            owner={pr.owner}
            repo={pr.repo}
            number={pr.number}
          />
        ))}
        <V2RunTraceLink podId={message.payload?.runPodId || message.pod_id} runId={message.payload?.runId} />
        {(() => {
          // Sprint B5: real reactions come from message.reactions (server-
          // aggregated `[{emoji, count, mine}]`); legacy fixtures use the
          // token-parsed list. Both are hoisted above as `renderList` so the
          // hover cluster shares the trigger. This row now renders ONLY when
          // there are chips (or a transient error) to show — the trigger
          // lives in the cluster, so the empty "bare band" state no longer
          // exists at all rather than being collapsed by CSS.
          if (renderList.length === 0 && !reactionError) return null;

          // Google-Chat-style attribution: build a names-line for the
          // reaction-chip tooltip from the decorated `users` array when
          // the backend includes it (reactionAttributionService). Falls
          // back to count-only on older servers / fixtures.
          const formatReactionTitle = (r: typeof renderList[number]): string => {
            const live = r as { users?: Array<{ username: string; displayName?: string }> };
            const users = Array.isArray(live.users) ? live.users : [];
            if (!users.length) {
              return `${r.count} ${r.emoji}${r.mine ? ' (you)' : ''}`;
            }
            const names = users.map((u) => u.displayName || u.username);
            // Caller's user ID isn't threaded down here; rather than
            // guessing which entry in `users` is the caller, append a
            // single "(you)" suffix to the whole line when r.mine —
            // matches Google Chat's behavior on its own reaction
            // tooltips and avoids mis-labelling an arbitrary entry.
            return `${names.join(', ')} reacted with ${r.emoji}${r.mine ? ' (you)' : ''}`;
          };

          const visible = reactionsExpanded ? renderList : renderList.slice(0, MAX_REACTION_CHIPS);
          const hidden = renderList.length - visible.length;
          return (
            <div className="v2-msg__reactions" aria-label="Reactions">
              {visible.map((r, idx) => (
                <button
                  key={`${r.emoji}-${idx}`}
                  type="button"
                  className={`v2-msg__reaction${r.mine ? ' v2-msg__reaction--mine' : ''}`}
                  title={formatReactionTitle(r)}
                  onClick={() => toggleReaction(r.emoji, !!r.mine)}
                  disabled={!canInteract}
                >
                  <span className="v2-msg__reaction-emoji">{r.emoji}</span>
                  <span className="v2-msg__reaction-count">{r.count}</span>
                </button>
              ))}
              {hidden > 0 && (
                <button type="button" className="v2-msg__reaction v2-msg__reaction--more" onClick={() => setReactionsExpanded(true)} aria-label={t('podChat.reactions.more', { count: hidden })}>
                  +{hidden}
                </button>
              )}
              {reactionError && (
                <span className="v2-msg__reaction-error" role="alert">{reactionError}</span>
              )}
            </div>
          );
        })()}
      </div>
    </div>
  );
};

// F740: this message's chips name the agents its handles reached when it was
// sent (`mention_targets`), not whoever holds the handle in the pod now. Only
// chips read the pins: the author line and every other lookup in the row keep
// the pod's labels. Rows are siblings, never nested, so one message's pins
// reach only its own row. A pinned agent is looked up by its own username,
// never by a handle another agent now answers to.
const V2MessageRowWithPins: React.FC<V2MessageRowProps> = (props) => {
  const identities = useMentionIdentityLabels();
  const targets = props.message.mention_targets;
  const pins = useMemo(() => mentionPinsFor(identities, targets), [identities, targets]);
  return (
    <MentionPinsContext.Provider value={pins}>
      <V2MessageRow {...props} />
    </MentionPinsContext.Provider>
  );
};

// Memoized: a live message appends one row, and every other row's props are
// unchanged, so only the new row renders. Callers keep the callbacks and maps
// they pass here stable (V2Thread's aimAtMessageThread reads messages by ref).
export default React.memo(V2MessageRowWithPins);
