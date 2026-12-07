import React, { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { AgentWorkRecord, repoLabel } from '../utils/agentWork';
import { localizeRelativeTime } from '../utils/localizeRelativeTime';

// ADR-038 §2 and §5 (F657): one line under an agent in the pod inspector,
// `owner/name · branch · N files`. It opens to the paths, who shared it and how
// old it is. When the viewer owns this agent or one it overlaps with, it also
// says which files both changed; everyone else sees only a mark on those files.

const SHOWN_SHARED_PATHS = 3;

/**
 * "a and b", "a, b and c" ("a 和 b", "a、b 和 c"): the app's words, not the
 * browser's. A last item that is a phrase, not a name ("2 more files"), takes
 * its own key, since zh sets no space between 和 and 另外.
 */
const joinList = (items: string[], t: TFunction, lastIsPhrase = false, or = false): string => {
  if (items.length < 2) return items[0] || '';
  const pair = or ? 'listPairOr' : lastIsPhrase ? 'listPairPhrase' : 'listPair';
  return t(`inspector.workspace.work.${pair}`, {
    first: items.slice(0, -1).join(t('inspector.workspace.work.listSeparator')),
    last: items[items.length - 1],
  });
};

interface Props {
  work: AgentWorkRecord | null;
  agentLabel: string;
  labelFor: (agentName: string, instanceId: string) => string;
  ownsAgent: (agentName: string, instanceId: string) => boolean;
  now?: number;
}

const V2InspectorWorkLine: React.FC<Props> = ({ work, agentLabel, labelFor, ownsAgent, now }) => {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const summaryId = useId();
  if (!work) return null;

  // An empty list that was cut short (every path too long to keep) still had
  // changes, so it never reads as "no changed files".
  const files = work.paths
    ? (work.paths.length === 0
      ? t(work.pathsTruncated ? 'inspector.workspace.work.filesUnlisted' : 'inspector.workspace.work.noFiles')
      : work.pathsTruncated ? t('inspector.workspace.work.filesAtLeast', { count: work.paths.length })
        : t('inspector.workspace.work.files', { count: work.paths.length }))
    : null;
  // Three parts, so the narrow inspector trims the repo and the branch, never to
  // nothing, and never the file count. The text still reads `owner/name · branch · N files`.
  const parts = ([['repo', repoLabel(work.repo)], ['branch', work.branch], ['files', files]] as Array<[string, string | null]>)
    .filter((part): part is [string, string] => Boolean(part[1]));

  const { overlap } = work;
  const peers = overlap ? overlap.with.map((peer) => labelFor(peer.agentName, peer.instanceId)) : [];
  const shared = new Set(overlap?.paths || []);
  const showSentence = Boolean(overlap) && (work.viewerOwns
    || overlap!.with.some((peer) => ownsAgent(peer.agentName, peer.instanceId)));
  // F712: each peer says which shared paths it changed, so with two or more
  // the sentence and the mark name exact pairs. A record from a server without
  // that keeps the union's wording: "some of the same files", "Kai or Juno".
  const perPeer = Boolean(overlap) && overlap!.with.every((peer) => Boolean(peer.paths));
  const pathList = (paths: string[]) => {
    const named = paths.slice(0, SHOWN_SHARED_PATHS);
    const more = paths.length - named.length;
    return more > 0
      ? joinList([...named, t('inspector.workspace.work.morePaths', { count: more })], t, true)
      : joinList(named, t);
  };
  let sentences: Array<{ key: string; text: string }> = [];
  if (overlap && showSentence) {
    // One peer, or one sentence per peer: "Wren and Kai both changed a.ts."
    if (perPeer && peers.length > 1) {
      sentences = overlap.with.map((peer, index) => ({
        key: `${peer.agentName}:${peer.instanceId}`,
        text: t('inspector.workspace.work.overlap', {
          agents: joinList([agentLabel, peers[index]], t), paths: pathList(peer.paths!),
        }),
      }));
    } else {
      sentences = [{
        key: 'all',
        text: t(peers.length > 1 ? 'inspector.workspace.work.overlapMany' : 'inspector.workspace.work.overlap', {
          agents: joinList([agentLabel, ...peers], t), paths: pathList(overlap.paths),
        }),
      }];
    }
  }
  // The mark names the peers that changed that path. Without per-peer paths,
  // a path is shared with at least one peer, not necessarily all, so more than
  // one reads "Kai or Juno".
  const unionChanged = t('inspector.workspace.work.alsoChanged', { agents: joinList(peers, t, false, true) });
  const alsoChanged = (path: string) => {
    if (!perPeer) return unionChanged;
    const named = overlap!.with.flatMap((peer, index) => (peer.paths!.includes(path) ? [peers[index]] : []));
    return named.length ? t('inspector.workspace.work.alsoChanged', { agents: joinList(named, t) }) : unionChanged;
  };
  const age = work.receivedAt ? localizeRelativeTime(work.receivedAt, t, { pastEvent: true, now }) : null;
  let provenance: string | null = null;
  if (work.ownerName && age) provenance = t('inspector.workspace.work.sharedByAge', { owner: work.ownerName, age });
  else if (work.ownerName) provenance = t('inspector.workspace.work.sharedBy', { owner: work.ownerName });
  else if (age) provenance = age;

  return (
    <div className="v2-workspace-inspector__work" data-overlap={overlap ? 'true' : undefined}>
      <button
        type="button"
        className="v2-workspace-inspector__work-toggle"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={t('inspector.workspace.work.toggle', { agent: agentLabel })}
        aria-describedby={summaryId}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="v2-workspace-inspector__work-summary" id={summaryId} title={parts.map(([, text]) => text).join(' · ')}>
          {parts.map(([kind, text], index) => (
            <React.Fragment key={kind}>
              {index > 0 && <span className="v2-workspace-inspector__work-sep">{' · '}</span>}
              <span className="v2-workspace-inspector__work-part" data-part={kind}>{text}</span>
            </React.Fragment>
          ))}
          {/* The folded line's mark, in words, so a screen reader hears it before opening. */}
          {overlap && <span className="v2-workspace-inspector__work-hidden">{t('inspector.workspace.work.overlapAloud')}</span>}
        </span>
      </button>
      {open && (
        <div className="v2-workspace-inspector__work-panel" id={panelId}>
          {sentences.map(({ key, text }) => <p key={key} className="v2-workspace-inspector__work-overlap">{text}</p>)}
          {work.paths ? (
            work.paths.length > 0 && (
              <ul className="v2-workspace-inspector__work-paths">
                {work.paths.map((path) => (
                  <li
                    key={path}
                    data-shared={shared.has(path) ? 'true' : undefined}
                    title={shared.has(path) && showSentence ? alsoChanged(path) : undefined}
                  >
                    {path}
                    {/* The mark is a square nobody can read aloud, so the words go with it.
                        Only an owner of either agent learns which agent (ADR-038 §5). */}
                    {shared.has(path) && (
                      <span className="v2-workspace-inspector__work-hidden">
                        {t('inspector.workspace.work.markAloud', {
                          text: showSentence ? alsoChanged(path) : t('inspector.workspace.work.alsoChangedQuiet'),
                        })}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )
          ) : <p className="v2-workspace-inspector__work-note">{t('inspector.workspace.work.branchOnly')}</p>}
          {sentences.length > 0 && work.pathsTruncated && (
            <p className="v2-workspace-inspector__work-note">{t('inspector.workspace.work.comparedListed')}</p>
          )}
          {work.untrackedCount > 0 && (
            <p className="v2-workspace-inspector__work-note">{t('inspector.workspace.work.untracked', { count: work.untrackedCount })}</p>
          )}
          {provenance && <p className="v2-workspace-inspector__work-note">{provenance}</p>}
        </div>
      )}
    </div>
  );
};

export default V2InspectorWorkLine;
