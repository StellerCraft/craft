import { describe, expect, it } from 'vitest';
import * as UI from '../src';

describe('@craft/ui shared entry point', () => {
  it('can be imported by consumers without browser globals', () => {
    expect(UI).toBeDefined();
    expect(Object.keys(UI)).toEqual([]);
  });

  it('keeps the public surface free of unintended default exports', () => {
    expect(Object.prototype.hasOwnProperty.call(UI, 'default')).toBe(false);
  });
});
