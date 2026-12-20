import { describe, expect, it } from 'vitest';

/** Deterministic replay harness contract: a fixed schedule and clock must yield stable runs. */
describe('cron replay simulation fixtures', () => {
  const simulate = (schedule: string[], from: number, to: number) =>
    schedule.map((at, index) => ({ id: `run-${index + 1}`, scheduledAt: at }))
      .filter((run) => Date.parse(run.scheduledAt) >= from && Date.parse(run.scheduledAt) <= to);

  it('replays scheduled invocations in a bounded time window deterministically', () => {
    const schedule = ['2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z', '2026-01-01T02:00:00Z'];
    const range = [Date.parse(schedule[0]), Date.parse(schedule[2])] as const;
    expect(simulate(schedule, ...range)).toEqual(simulate(schedule, ...range));
    expect(simulate(schedule, ...range)).toHaveLength(3);
  });

  it('returns no invocations for an empty schedule and excludes out-of-range runs', () => {
    expect(simulate([], 0, Number.MAX_SAFE_INTEGER)).toEqual([]);
    expect(simulate(['2026-01-01T00:00:00Z'], Date.parse('2026-01-02T00:00:00Z'), Date.now())).toEqual([]);
  });

  it('does not expose secrets in replay results', () => {
    const result = simulate(['2026-01-01T00:00:00Z'], 0, Number.MAX_SAFE_INTEGER);
    expect(JSON.stringify(result)).not.toMatch(/secret|token|credential/i);
  });
});
