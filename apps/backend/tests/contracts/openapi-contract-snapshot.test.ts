import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('OpenAPI contract snapshot', () => {
  it('keeps documented API paths and methods in a stable snapshot', () => {
    const spec = readFileSync(resolve(__dirname, '../../openapi.yaml'), 'utf8');
    const routes = [...spec.matchAll(/^  (\/[^:]+):\s*\n((?:    \w+:.*\n?)*)/gm)]
      .map(([, path, methods]) => `${path} ${[...methods.matchAll(/^    (get|post|put|patch|delete):/gm)].map(([, method]) => method.toUpperCase()).join(',')}`);
    expect(routes.length).toBeGreaterThan(0);
    expect(routes).toMatchSnapshot();
  });
});
