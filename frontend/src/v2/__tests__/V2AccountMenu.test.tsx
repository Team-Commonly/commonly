// @ts-nocheck
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import i18n, { i18nReady } from '../../i18n';
import { AuthContext } from '../../context/AuthContext';
import V2AccountMenu from '../components/V2AccountMenu';

describe('V2AccountMenu avatar', () => {
  test('uses the signed-in human identity and has no online dot', () => {
    const user = {
      _id: 'user-paper-233',
      username: 'Ada',
      profilePicture: 'default',
      role: 'member',
    };
    const auth = {
      currentUser: user,
      user,
      token: null,
      loading: false,
      error: null,
      isAuthenticated: true,
      register: jest.fn(),
      login: jest.fn(),
      logout: jest.fn(),
      updateProfile: jest.fn(),
    };

    const { container } = render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter>
          <div className="v2-root"><V2AccountMenu /></div>
        </MemoryRouter>
      </AuthContext.Provider>,
    );

    expect(screen.getByRole('button', { name: 'Open account menu' })).toBeInTheDocument();
    const avatar = container.querySelector('.v2-rail__account .v2-avatar');
    expect(avatar).toHaveClass('v2-avatar--md');
    expect(avatar.querySelector('.v2-avatar__online')).toBeNull();
    expect(avatar.querySelector('img')).toHaveAttribute('alt', 'Ada');
    expect(avatar.querySelector('img').getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
  });
});

test('the account menu reads in Chinese', async () => {
  await i18nReady;
  await act(async () => { await i18n.changeLanguage('zh-CN'); });
  const auth = { currentUser: { _id: 'u1', username: 'mei' }, logout: jest.fn() };
  render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter>
        <div className="v2-root"><V2AccountMenu /></div>
      </MemoryRouter>
    </AuthContext.Provider>,
  );

  fireEvent.click(screen.getByRole('button', { name: '打开账号菜单' }));
  expect(screen.getByRole('navigation', { name: '账号' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '设置' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '退出登录' })).toBeInTheDocument();
  await act(async () => { await i18n.changeLanguage('en'); });
});

describe('the account menu popover', () => {
  const auth = { currentUser: { _id: 'u1', username: 'Ada' }, logout: jest.fn() };
  const renderMenu = () => render(
    <AuthContext.Provider value={auth}>
      <MemoryRouter>
        <div className="v2-root"><V2AccountMenu /></div>
        <button type="button">elsewhere</button>
      </MemoryRouter>
    </AuthContext.Provider>,
  );

  test('opens inside the v2 root with no MUI paper, focusing its first item', () => {
    const { container } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Open account menu' }));

    const menu = screen.getByRole('navigation', { name: 'Account' });
    expect(container.querySelector('.v2-root').contains(menu)).toBe(true);
    expect(menu.closest('.v2-rail-menu')).toHaveClass('v2-account-menu__popover');
    expect(document.querySelector('.MuiPaper-root, .MuiPopover-root')).toBeNull();
    expect(screen.getByRole('button', { name: 'Settings' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Open account menu' })).toHaveAttribute('aria-expanded', 'true');
  });

  test('Escape closes it and returns focus to the avatar button', () => {
    renderMenu();
    const opener = screen.getByRole('button', { name: 'Open account menu' });
    fireEvent.click(opener);
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(screen.queryByRole('navigation', { name: 'Account' })).toBeNull();
    expect(opener).toHaveFocus();
    expect(opener).toHaveAttribute('aria-expanded', 'false');
  });

  test('a press outside closes it, and a second press on the opener closes it too', () => {
    renderMenu();
    const opener = screen.getByRole('button', { name: 'Open account menu' });
    fireEvent.click(opener);
    fireEvent.mouseDown(screen.getByRole('button', { name: 'elsewhere' }));
    expect(screen.queryByRole('navigation', { name: 'Account' })).toBeNull();

    fireEvent.click(opener);
    fireEvent.mouseDown(opener);
    fireEvent.click(opener);
    expect(screen.queryByRole('navigation', { name: 'Account' })).toBeNull();
  });
});
