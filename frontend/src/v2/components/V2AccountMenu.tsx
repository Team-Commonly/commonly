import React, { useCallback, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../../context/AuthContext';
import V2Avatar from './V2Avatar';
import V2RailMenu from './V2RailMenu';
import { ShellGlyph } from '../icons/glyphs';

const V2AccountMenu: React.FC = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { currentUser, logout } = useAuth();
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null);
  const open = Boolean(anchorEl);

  const close = useCallback(() => setAnchorEl(null), []);
  const go = (path: string) => {
    navigate(path);
    close();
  };

  return (
    <>
      <button
        type="button"
        className="v2-rail__account"
        aria-label={t('common.account.open')}
        aria-expanded={open}
        aria-controls={open ? 'v2-account-options' : undefined}
        onClick={(event) => setAnchorEl(anchorEl ? null : event.currentTarget)}
        title={t('common.account.label')}
      >
        <V2Avatar
          name={currentUser?.username || t('common.you')}
          src={currentUser?.profilePicture}
          size="md"
          kind="human"
          seed={currentUser?._id || currentUser?.id}
        />
      </button>
      <V2RailMenu anchor={anchorEl} onClose={close} className="v2-account-menu__popover">
        <nav id="v2-account-options" className="v2-account-menu__list" aria-label={t('common.account.label')}>
          <button type="button" className="v2-account-menu__item" onClick={() => go('/v2/settings')}>
            <ShellGlyph name="person" />
            <span>{t('common.nav.settings')}</span>
          </button>
          <button type="button" className="v2-account-menu__item" onClick={() => go('/v2/connect')}>
            <ShellGlyph name="plug" />
            <span>{t('common.pageTitle.connect')}</span>
          </button>
          <button type="button" className="v2-account-menu__item" onClick={() => { logout(); close(); }}>
            <ShellGlyph name="logout" />
            <span>{t('common.account.signOut')}</span>
          </button>
        </nav>
      </V2RailMenu>
    </>
  );
};

export default V2AccountMenu;
