// F847: help that arrives on its own. Mounted when a command is copied, it shows
// its children a minute later, without asking anything first. The question it
// replaces ("Why isn't it answering?") was never answered by anyone.
import React, { useEffect, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';

export const AFTER_COPY_MS = 60_000;

const V2AfterCopy: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [due, setDue] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setDue(true), AFTER_COPY_MS);
    return () => clearTimeout(timer);
  }, []);
  return due ? <>{children}</> : null;
};

interface V2CopyFixesProps {
  // The start command, the Claude Code tools command, or Cursor's settings,
  // which no terminal runs, so only the Node line applies there.
  kind: 'start' | 'claude' | 'cursor';
  windows: boolean;
}

/** The short fixes under a copied command, a minute after the copy. */
export const V2CopyFixes: React.FC<V2CopyFixesProps> = ({ kind, windows }) => {
  const { t } = useTranslation();
  const node = kind === 'cursor' ? 'nodeCursor' : windows ? 'nodeWindows' : 'node';
  return (
    <V2AfterCopy>
      <div className="v2-byo__listen-note v2-byo__fixes" role="status" data-testid={`byo-fixes-${kind}`}>
        <p>{t('agentByo.fixes.title')}</p>
        <ul>
          {kind !== 'cursor' && <li>{t('agentByo.fixes.newWindow')}</li>}
          <li>
            <Trans
              i18nKey={`agentByo.fixes.${node}`}
              components={{
                cmd: <code />,
                site: <a className="v2-byo__link" href="https://nodejs.org" target="_blank" rel="noopener noreferrer" />,
              }}
            />
          </li>
          {kind === 'claude' && <li><Trans i18nKey="agentByo.fixes.claudeMissing" components={{ cmd: <code /> }} /></li>}
          {kind !== 'cursor' && <li>{t(windows ? 'agentByo.fixes.powershell' : 'agentByo.fixes.onWindows')}</li>}
        </ul>
      </div>
    </V2AfterCopy>
  );
};

export default V2AfterCopy;
