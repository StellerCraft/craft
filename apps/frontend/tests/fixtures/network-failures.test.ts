import { describe, expect, it } from 'vitest';
import { networkFailureFixtures } from './network-failures';

describe('network failure fixtures', () => {
  it('models offline, server error, and timeout failures', async () => {
    await expect(networkFailureFixtures.offline()).rejects.toThrow('Failed to fetch');
    expect((await networkFailureFixtures.serverError()).status).toBe(503);
    await expect(networkFailureFixtures.timeout()).rejects.toMatchObject({ name: 'TimeoutError' });
  });
});
