import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelMockOp, cancelOperation, getState, MOCK_QUEUE, runOperation, setState } from './store';

/** The offline demo's fetch, pull and push: a second one waits its turn instead of being refused. */
describe('offline demo: operations queue', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setState({ operation: null, queues: {}, toasts: [], errors: [], errorOpen: null });
  });
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('runs them one after another, lists them in the queue, and Stop starts the next', () => {
    const done: string[] = [];
    runOperation('Fetching origin', 500, [], () => done.push('fetch'));
    runOperation('Pulling main (merge)', 500, [], () => done.push('pull'));
    runOperation('Pushing main to origin', 500, [], () => done.push('push'));
    // it used to say "Already running: Fetching origin" and drop the pull
    expect(getState().toasts.some((t) => /Already running/.test(t.text))).toBe(false);
    expect(getState().queues[MOCK_QUEUE].map((i) => [i.label, i.state])).toEqual([
      ['Fetching origin', 'running'],
      ['Pulling main (merge)', 'queued'],
      ['Pushing main to origin', 'queued'],
    ]);
    expect(getState().operation?.label).toBe('Fetching origin');
    // a waiting one is taken out
    cancelMockOp(getState().queues[MOCK_QUEUE][2].id);
    expect(getState().queues[MOCK_QUEUE]).toHaveLength(2);
    vi.advanceTimersByTime(600);
    expect(done).toEqual(['fetch']);
    expect(getState().operation?.label).toBe('Pulling main (merge)');
    // the panel's Stop stops the running one
    cancelOperation();
    expect(getState().toasts.at(-1)).toMatchObject({ text: 'Pulling main (merge): stopped' });
    vi.advanceTimersByTime(1000);
    expect(done).toEqual(['fetch']);
    expect(getState().operation).toBeNull();
    expect(getState().queues[MOCK_QUEUE]).toBeUndefined();
  });
});
