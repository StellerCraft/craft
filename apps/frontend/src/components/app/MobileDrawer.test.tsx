import React, { useState } from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MobileDrawer } from './MobileDrawer';

const nav = vi.hoisted(() => ({ pathname: '/app/deployments' }));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const USER = { name: 'Ada Lovelace', email: 'ada@example.com' } as any;
const NAV_ITEMS: any[] = [];

const user = { name: 'Test User', email: 'test@example.com', avatar: undefined };
const navItems = [
  { id: 'dashboard', label: 'Dashboard', icon: <svg />, path: '/app' },
  { id: 'templates', label: 'Templates', icon: <svg />, path: '/app/templates' },
];

/** Mirrors AppShell: the onClose callback is an inline arrow that changes identity on every render. */
function Harness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open menu
      </button>
      <MobileDrawer
        open={open}
        onClose={() => setOpen(false)}
        user={USER}
        navItems={NAV_ITEMS}
      />
    </>
  );
}

describe('MobileDrawer focus and open state', () => {
  it('stays open after opening when the parent re-renders with a new onClose', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-hidden')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close menu' }));
  });

  it('restores focus to the trigger when closed', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(document.activeElement).toBe(trigger);
  });

  it('closes on Escape and restores focus to the trigger', () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    trigger.focus();
    fireEvent.click(trigger);

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });
    expect(screen.getByRole('dialog').getAttribute('aria-hidden')).toBe('true');
    expect(document.activeElement).toBe(trigger);
  });

  it('closes when the route changes', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <MobileDrawer open onClose={onClose} user={USER} navItems={NAV_ITEMS} />
    );
    expect(onClose).not.toHaveBeenCalled();

    nav.pathname = '/app/settings';
    rerender(<MobileDrawer open onClose={onClose} user={USER} navItems={NAV_ITEMS} />);
    expect(onClose).toHaveBeenCalledOnce();
    nav.pathname = '/app/deployments';
  });
});

describe('MobileDrawer layout', () => {
  it('constrains the drawer to the viewport height so the nav scrolls and the footer stays visible', () => {
    const { getByRole, container } = render(
      <MobileDrawer open onClose={vi.fn()} user={user as never} navItems={navItems as never} />
    );

    const aside = getByRole('dialog');
    expect(aside.className).toContain('h-full');
    expect(aside.className).toContain('flex-col');
    expect(aside.className).toContain('overflow-hidden');

    const nav = container.querySelector('nav');
    expect(nav?.className).toContain('flex-1');
    expect(nav?.className).toContain('min-h-0');
    expect(nav?.className).toContain('overflow-y-auto');

    const footer = aside.lastElementChild as HTMLElement;
    expect(footer.className).toContain('shrink-0');
  });
});
