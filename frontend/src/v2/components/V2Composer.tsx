import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import V2Avatar from './V2Avatar';
import { ShellGlyph } from '../icons/glyphs';
import type { V2Message } from '../hooks/useV2PodDetail';
import { trackUsageOnce } from '../utils/usageEvents';
import { runCommandForThisComputer } from '../utils/agentConnection';

export interface V2ComposerMention {
  id: string;
  label: string;
  subtitle: string;
  avatar?: string | null;
  kind?: 'agent' | 'human';
  seed?: string;
  value: string;
}

export interface V2ComposerWarning {
  agentName: string;
  state: 'gone-dark' | 'never-connected';
  fixCommand?: string;
  /** Bring your own, where this agent can get a key; only its installer has one. */
  connectLink?: string;
  /** A push webhook whose last delivery failed, not a listener that went quiet. */
  webhookFailed?: boolean;
  /** Never connected, used only over MCP: it reads when opened in its app, never on a mention. */
  mcpOnly?: boolean;
}

/**
 * F781: whose turns an ask spends, for an agent the viewer didn't install. The
 * server sends the owner's label only, never a count of their turns.
 */
export interface V2ComposerAskNote {
  agentName: string;
  kind: 'owner-turns' | 'own-setup';
  owner?: string;
  approvesFirst?: boolean;
  approver?: string;
}

interface V2ComposerProps {
  podName: string;
  /** Replaces "Message <pod>" when nothing is being replied to. */
  placeholder?: string;
  authorName: string;
  draft: string;
  sending: boolean;
  uploading: boolean;
  sendError?: string | null;
  composerError?: string | null;
  replyTarget: V2Message | null;
  threadTarget: { id: string; preview: string } | null;
  mentionOpen: boolean;
  mentionIndex: number;
  mentions: V2ComposerMention[];
  warnings: V2ComposerWarning[];
  /** F781: one line per mentioned agent someone else installed; a reach warning wins. */
  askNotes?: V2ComposerAskNote[];
  inputRef: React.RefObject<HTMLTextAreaElement>;
  fileInputRef: React.RefObject<HTMLInputElement>;
  mentionDropdownRef: React.RefObject<HTMLDivElement>;
  onDraftChange: (value: string, cursor: number | null) => void;
  onDraftPointer: (value: string, cursor: number | null) => void;
  onKeyDown: React.KeyboardEventHandler<HTMLTextAreaElement>;
  onMentionSelect: (item: V2ComposerMention) => void;
  onSend: () => void;
  onAttach: (file: File | null) => void;
  // Direction C plus menu: attach any file, attach an image, or paste an image
  // from the clipboard. The first two open the file input with the right
  // accept; the third reads the clipboard (falls back to the file input when
  // the browser refuses).
  onPasteFromClipboard?: () => void;
  onCancelReply: () => void;
  onCancelThread: () => void;
  /** One line above the box about what is in it, with a way to close it. */
  note?: React.ReactNode;
  onCloseNote?: () => void;
  /** The draft can't go yet, though it holds text. */
  sendBlocked?: boolean;
}

// One line at rest, five lines at most; past that the textarea scrolls.
const LINE_HEIGHT = 20;
const MAX_LINES = 5;
const VERTICAL_PADDING = 12;
const FILE_ACCEPT = 'image/*,.pdf,.md,.txt,.csv,.json,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.odt,.ods,.odp,.zip';

/** The one bounded input surface for a workspace thread (direction C). */
const V2Composer: React.FC<V2ComposerProps> = ({
  podName,
  placeholder,
  authorName,
  draft,
  sending,
  uploading,
  sendError,
  composerError,
  replyTarget,
  threadTarget,
  mentionOpen,
  mentionIndex,
  mentions,
  warnings,
  askNotes = [],
  inputRef,
  fileInputRef,
  mentionDropdownRef,
  onDraftChange,
  onDraftPointer,
  onKeyDown,
  onMentionSelect,
  onSend,
  onAttach,
  onPasteFromClipboard,
  onCancelReply,
  onCancelThread,
  note,
  onCloseNote,
  sendBlocked = false,
}) => {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [accept, setAccept] = useState(FILE_ACCEPT);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const hasText = draft.trim().length > 0;

  // Grow with the draft up to five lines, then scroll inside the field.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = LINE_HEIGHT * MAX_LINES + VERTICAL_PADDING;
    const next = Math.min(el.scrollHeight, max);
    el.style.height = `${Math.max(next, LINE_HEIGHT + VERTICAL_PADDING)}px`;
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
  }, [draft, inputRef]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onEsc = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onEsc);
    };
  }, [menuOpen]);

  const openFileInput = (nextAccept: string) => {
    setAccept(nextAccept);
    setMenuOpen(false);
    // The accept attribute must be on the input before the picker opens.
    window.setTimeout(() => fileInputRef.current?.click(), 0);
  };

  const pasteFromClipboard = () => {
    setMenuOpen(false);
    if (onPasteFromClipboard) onPasteFromClipboard();
    else openFileInput('image/*');
  };

  // The aim chip (direction C): `↳ replying in thread` / `↳ replying to <author>`,
  // mono lowercase, inside the row before the placeholder.
  const target = threadTarget
    ? { label: t('podChat.composer.aimThread'), cancel: onCancelThread }
    : replyTarget
      ? { label: t('podChat.composer.aimReply', { author: replyTarget.user?.username || t('podChat.messageFallback') }), cancel: onCancelReply }
      : null;

  return (
    <div className={`v2-composer${hasText ? ' v2-composer--typing' : ''}${uploading ? ' v2-composer--uploading' : ''}`}>
      {note && (
        <div className="v2-composer__note">
          <span role="status">{note}</span>
          <button type="button" className="v2p-b v2p-b-g v2p-ib v2p-b-sm" aria-label={t('podChat.cancelReply')} onClick={onCloseNote}>
            <ShellGlyph name="close" size={14} />
          </button>
        </div>
      )}
      <div className="v2-composer__row">
        <div className="v2-composer__plus-wrap" ref={menuRef}>
          <button
            type="button"
            className="v2p-b v2p-b-g v2p-ib v2-composer__plus"
            aria-label={t('podChat.composer.more')}
            title={t('podChat.composer.more')}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((open) => !open)}
            disabled={uploading}
          >
            <ShellGlyph name="plus" size={16} />
          </button>
          {menuOpen && (
            <div className="v2-composer__menu" role="menu" aria-label={t('podChat.composer.more')}>
              <button type="button" role="menuitem" onClick={() => openFileInput(FILE_ACCEPT)}>{t('podChat.composer.attachFile')}</button>
              <button type="button" role="menuitem" onClick={() => openFileInput('image/*')}>{t('podChat.composer.attachImage')}</button>
              <button type="button" role="menuitem" onClick={pasteFromClipboard}>{t('podChat.composer.pasteImage')}</button>
            </div>
          )}
        </div>
        {target && (
          <span className="v2-composer__aim v2-composer__tag" role="status">
            {target.label}
            <button type="button" className="v2-composer__aim-cancel v2-composer__tag-cancel" aria-label={t('podChat.cancelReply')} onClick={target.cancel}><ShellGlyph name="close" size={12} /></button>
          </span>
        )}
        <div className="v2-composer__field">
          <textarea
            ref={inputRef}
            placeholder={threadTarget ? t('podChat.thread.replyInThread') : replyTarget ? t('podChat.composer.replyPlaceholder', { author: replyTarget.user?.username || t('podChat.messageFallback') }) : placeholder || t('podChat.composer.placeholder', { podName })}
            value={draft}
            rows={1}
            // that the composer was focused, once per screen load; never what's typed.
            onFocus={() => trackUsageOnce(`composer-focus:${window.location.pathname}`, 'composer-focus')}
            onChange={(event) => onDraftChange(event.target.value, event.target.selectionStart)}
            onClick={(event) => onDraftPointer(event.currentTarget.value, event.currentTarget.selectionStart)}
            onKeyUp={(event) => onDraftPointer(event.currentTarget.value, event.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
          />
          {mentionOpen && mentions.length > 0 && (
            <div className="v2-mention-dropdown" ref={mentionDropdownRef} role="listbox">
              {mentions.map((item, index) => (
                <button
                  type="button"
                  key={item.id}
                  className={`v2-mention-item${index === mentionIndex ? ' v2-mention-item--active' : ''}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onMentionSelect(item)}
                  role="option"
                  aria-selected={index === mentionIndex}
                >
                  <V2Avatar
                    name={item.label}
                    src={item.avatar || undefined}
                    size="sm"
                    tone="flat"
                    kind={item.kind}
                    seed={item.seed}
                  />
                  <span className="v2-mention-item__text">
                    {/* F645: the name people know; the subtitle carries the @handle that goes into the text. */}
                    <span className="v2-mention-item__label">{item.label || `@${item.value}`}</span>
                    <span className="v2-mention-item__sub">{item.subtitle}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
        {uploading && <span className="v2-composer__uploading" role="status">{t('podChat.composer.uploading')}</span>}
        {/* Design draws Send at rest. With no text it is disabled, keeping its
            name, so it never sends an empty draft. */}
        <button
          type="button"
          className="v2p-b v2p-b-p v2p-ib v2-composer__send"
          onClick={onSend}
          disabled={sending || !hasText || sendBlocked}
          aria-label={sending ? t('podChat.composer.sending') : t('podChat.composer.sendAria')}
          title={t('podChat.composer.sendTooltip', { name: authorName })}
        >
          <ShellGlyph name="send" size={16} />
        </button>
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept={accept}
        className="v2-composer__file"
        onChange={(event) => onAttach(event.target.files?.[0] || null)}
      />
      {(composerError || sendError) && <p className="v2-composer__error">{composerError || sendError}</p>}
      {warnings.length > 0 && (
        <div className="v2-composer__warnings" data-testid="mention-state-warning">
          {warnings.map((warning) => (
            <span key={warning.agentName}>
              {/* A key made on the page lives only in the MCP config, so the bare
                  run command can't start it there: the owner gets Connect instead. */}
              {warning.mcpOnly && warning.connectLink && (
                <>
                  {t('podChat.mentionState.mcpOnlyOwnerConnect', { handle: warning.agentName })}
                  {' '}
                  <Link to={warning.connectLink}>{t('agentConnection.connect')}</Link>
                </>
              )}
              {warning.mcpOnly && !warning.connectLink && (warning.fixCommand
                ? t('podChat.mentionState.mcpOnlyOwner', { handle: warning.agentName, command: runCommandForThisComputer(warning.fixCommand) })
                : t('podChat.mentionState.mcpOnlyPeer', { handle: warning.agentName }))}
              {!warning.mcpOnly && warning.connectLink && (
                <>
                  {t('podChat.mentionState.neverOwnerConnect', { handle: warning.agentName })}
                  {' '}
                  <Link to={warning.connectLink}>{t('agentConnection.connect')}</Link>
                </>
              )}
              {!warning.mcpOnly && !warning.connectLink && (warning.state === 'never-connected'
                ? (warning.fixCommand
                  ? t('podChat.mentionState.neverOwner', { handle: warning.agentName, command: runCommandForThisComputer(warning.fixCommand) })
                  : t('podChat.mentionState.neverPeer', { handle: warning.agentName }))
                : (warning.fixCommand
                  ? t(warning.webhookFailed ? 'podChat.mentionState.webhookOwner' : 'podChat.mentionState.darkOwner',
                    { handle: warning.agentName, command: runCommandForThisComputer(warning.fixCommand) })
                  : t(warning.webhookFailed ? 'podChat.mentionState.webhookPeer' : 'podChat.mentionState.darkPeer',
                    { handle: warning.agentName })))}
            </span>
          ))}
        </div>
      )}
      {askNotes.length > 0 && (
        <div className="v2-composer__warnings" data-testid="mention-ask-note">
          {askNotes.map((note) => {
            const cost = note.kind === 'owner-turns'
              ? (note.owner
                ? t('podChat.askCost.ownerTurns', { handle: note.agentName, owner: note.owner })
                : t('podChat.askCost.ownerTurnsUnnamed', { handle: note.agentName }))
              : (note.owner
                ? t('podChat.askCost.ownSetup', { handle: note.agentName, owner: note.owner })
                : t('podChat.askCost.ownSetupUnnamed', { handle: note.agentName }));
            const approval = !note.approvesFirst ? '' : (note.approver
              ? t('podChat.askCost.approvesFirst', { approver: note.approver })
              : t('podChat.askCost.approvesFirstUnnamed'));
            // Chinese runs sentences together with no space, so the join is a string too.
            const line = approval ? t('podChat.askCost.withApproval', { cost, approval }) : cost;
            return <span key={note.agentName}>{line}</span>;
          })}
        </div>
      )}
    </div>
  );
};

export default V2Composer;
