interface RequestCallbacks<T> {
  success: (value: T) => void;
  error: (error: unknown) => void;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export class StatisticsRequestCoordinator {
  private selectedOpponentId: string | null = null;
  private generation = 0;
  private controller: AbortController | null = null;
  private destroyed = false;

  selectOpponent(opponentId: string | null): void {
    this.invalidate();
    this.selectedOpponentId = opponentId;
  }

  async request<T>(
    load: (opponentId: string, signal: AbortSignal) => Promise<T>,
    callbacks: RequestCallbacks<T>,
  ): Promise<void> {
    const opponentId = this.selectedOpponentId;
    if (this.destroyed || opponentId === null) return;

    this.invalidate();
    const generation = this.generation;
    const controller = new AbortController();
    this.controller = controller;

    let value: T;
    try {
      value = await load(opponentId, controller.signal);
    } catch (error) {
      if (!this.isCurrent(generation, opponentId, controller) || isAbortError(error)) return;
      this.controller = null;
      callbacks.error(error);
      return;
    }

    if (!this.isCurrent(generation, opponentId, controller)) return;
    this.controller = null;
    callbacks.success(value);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.selectedOpponentId = null;
    this.invalidate();
  }

  private invalidate(): void {
    this.generation += 1;
    this.controller?.abort();
    this.controller = null;
  }

  private isCurrent(generation: number, opponentId: string, controller: AbortController): boolean {
    return (
      !this.destroyed &&
      this.generation === generation &&
      this.selectedOpponentId === opponentId &&
      this.controller === controller
    );
  }
}
