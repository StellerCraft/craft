import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const formStatus = vi.hoisted(() => ({ pending: false }));

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>();
  return {
    ...actual,
    useFormState: (_action: unknown, initial: unknown) => [initial, vi.fn()],
    useFormStatus: () => ({ pending: formStatus.pending }),
  };
});

vi.mock('./actions', () => ({
  signInAction: vi.fn(),
}));

import SignInForm from './SignInForm';

describe('SignInForm disabled state', () => {
  beforeEach(() => {
    formStatus.pending = false;
  });

  it('enables email and password inputs when no submission is pending', () => {
    render(<SignInForm />);

    expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText('Password') as HTMLInputElement).disabled).toBe(false);
  });

  it('disables email and password inputs while a submission is pending', () => {
    formStatus.pending = true;
    render(<SignInForm />);

    expect((screen.getByLabelText('Email address') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('Password') as HTMLInputElement).disabled).toBe(true);
  });
});
