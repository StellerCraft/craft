import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

describe('keyboard navigation matrix', () => {
  it.each([
    ['Tab', 'first'],
    ['Shift+Tab', 'last'],
  ])('moves focus with %s through interactive controls', async (key, expected) => {
    const user = userEvent.setup();
    render(<main><button type="button">first</button><a href="/next">middle</a><button type="button">last</button></main>);
    await user.keyboard(key);
    expect(screen.getByText(expected)).toHaveFocus();
  });
});
