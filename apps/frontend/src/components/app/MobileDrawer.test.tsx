import React, { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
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
