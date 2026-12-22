// Test helper: whole frames, played through the real store as the UI does it.
// Tests using it should mock ./api, so that the store does not try to save.
import { createSnookerStore, type SnookerStore } from './snooker-store';
import { colors, type ColorName } from './types';

const pot = (store: SnookerStore, ...balls: ColorName[]) =>
  balls.forEach((ball) => store.handlePot(ball, colors[ball].points));

/** Player 0 clears the table in one break of 147 */
export function playMaximum(gameId: string) {
  const store = createSnookerStore({ gameId, events: [] });
  for (let red = 0; red < 15; red++) pot(store, 'red', 'black');
  pot(store, 'yellow', 'green', 'brown', 'blue', 'pink', 'black');
  return store;
}

/** Ties at 49-49 on the final black, which player 1 pots */
export function playTie(gameId: string) {
  const store = createSnookerStore({ gameId, events: [] });
  // All reds are lost to fouls, leaving 28-32 and player 1 at the table
  for (let red = 0; red < 15; red++) store.handleFoul(4, true, false);
  store.handleMiss();
  pot(store, 'yellow', 'green');
  store.handleMiss();
  pot(store, 'brown');
  store.handleMiss();
  pot(store, 'blue');
  store.handleMiss();
  pot(store, 'pink');
  store.handleFoul(4, false, false);
  store.handleMiss();
  store.handleFoul(7, false, false);
  store.handleMiss();
  pot(store, 'black');
  return store;
}

/** The tie above, then a toss, a choice and the re-spotted black: 49-56 */
export function playRespot(gameId: string) {
  const store = playTie(gameId);
  store.tossForRespot();
  // The toss winner goes second, or first if player 1 won it, so player 1 is at the table
  store.chooseRespotTurn(store.getState().currentState.respotChoice === 1);
  pot(store, 'black');
  return store;
}
