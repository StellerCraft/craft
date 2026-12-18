import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MobileDrawer } from './MobileDrawer';

vi.mock('next/navigation', () => ({
  usePathname: () => '/app',
}));

const user = { name: 'Test User', email: 'test@example.com', avatar: undefined };
const navItems = [
  { id: 'dashboard', label: 'Dashboard', icon: <svg />, path: '/app' },
  { id: 'templates', label: 'Templates', icon: <svg />, path: '/app/templates' },
];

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
