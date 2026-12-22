import { describe, expect, it } from 'vitest';
import { StatisticsRequestCoordinator } from './statistics-request';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('statistics comparison request coordination', () => {
  it.each(['success', 'error'] as const)(
    'ignores a stale Bob %s after Cara is selected and lets Cara win',
    async (settlement) => {
      const coordinator = new StatisticsRequestCoordinator();
      const bob = deferred<string>();
      const cara = deferred<string>();
      const successes: string[] = [];
      const errors: unknown[] = [];
      let bobSignal: AbortSignal | undefined;

      coordinator.selectOpponent('bob-id');
      const bobRequest = coordinator.request(
        (_opponentId, signal) => {
          bobSignal = signal;
          return bob.promise;
        },
        { success: (value) => successes.push(value), error: (error) => errors.push(error) },
      );

      coordinator.selectOpponent('cara-id');
      expect(bobSignal?.aborted).toBe(true);
      const caraRequest = coordinator.request((_opponentId, _signal) => cara.promise, {
        success: (value) => successes.push(value),
        error: (error) => errors.push(error),
      });

      if (settlement === 'success') bob.resolve('Bob response');
      else bob.reject(new Error('Bob failed'));
      await bobRequest;
      expect(successes).toEqual([]);
      expect(errors).toEqual([]);

      cara.resolve('Cara response');
      await caraRequest;
      expect(successes).toEqual(['Cara response']);
      expect(errors).toEqual([]);
    },
  );

  it('invalidates the prior request before retrying the selected opponent', async () => {
    const coordinator = new StatisticsRequestCoordinator();
    const first = deferred<string>();
    const second = deferred<string>();
    const successes: string[] = [];
    let firstSignal: AbortSignal | undefined;

    coordinator.selectOpponent('bob-id');
    const firstRequest = coordinator.request(
      (_opponentId, signal) => {
        firstSignal = signal;
        return first.promise;
      },
      { success: (value) => successes.push(value), error: () => undefined },
    );
    const secondRequest = coordinator.request((_opponentId, _signal) => second.promise, {
      success: (value) => successes.push(value),
      error: () => undefined,
    });

    expect(firstSignal?.aborted).toBe(true);
    first.resolve('first');
    second.resolve('second');
    await Promise.all([firstRequest, secondRequest]);
    expect(successes).toEqual(['second']);
  });

  it('suppresses stale completions after the opponent is reset', async () => {
    const coordinator = new StatisticsRequestCoordinator();
    const response = deferred<string>();
    const successes: string[] = [];
    const errors: unknown[] = [];
    let signal: AbortSignal | undefined;

    coordinator.selectOpponent('bob-id');
    const request = coordinator.request(
      (_opponentId, requestSignal) => {
        signal = requestSignal;
        return response.promise;
      },
      { success: (value) => successes.push(value), error: (error) => errors.push(error) },
    );
    coordinator.selectOpponent(null);
    expect(signal?.aborted).toBe(true);

    response.resolve('stale');
    await request;
    expect(successes).toEqual([]);
    expect(errors).toEqual([]);
  });

  it('suppresses stale errors after the coordinator is destroyed', async () => {
    const coordinator = new StatisticsRequestCoordinator();
    const response = deferred<string>();
    const errors: unknown[] = [];
    let signal: AbortSignal | undefined;

    coordinator.selectOpponent('bob-id');
    const request = coordinator.request(
      (_opponentId, requestSignal) => {
        signal = requestSignal;
        return response.promise;
      },
      { success: () => undefined, error: (error) => errors.push(error) },
    );
    coordinator.destroy();
    expect(signal?.aborted).toBe(true);

    response.reject(new Error('late failure'));
    await request;
    expect(errors).toEqual([]);
  });

  it('does not report AbortError as a comparison failure', async () => {
    const coordinator = new StatisticsRequestCoordinator();
    const errors: unknown[] = [];
    coordinator.selectOpponent('bob-id');

    await coordinator.request(
      async () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      },
      { success: () => undefined, error: (error) => errors.push(error) },
    );

    expect(errors).toEqual([]);
  });
});
