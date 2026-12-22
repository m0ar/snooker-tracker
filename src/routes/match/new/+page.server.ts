import { fail, redirect } from '@sveltejs/kit';
import { getGameStore } from '$lib/server/game-store';
import { createMatch, getMatch, type Opponent } from '$lib/server/matches';
import type { Actions, PageServerLoad } from './$types';

/** The opponent of an earlier match, for a rematch */
async function previousOpponent(db: D1Database, gameId: string, userId: string) {
  const match = await getMatch(db, gameId);
  const mine = match?.players.findIndex((player) => player.userId === userId);
  if (!match || mine === undefined || mine < 0) return null;

  const opponent = match.players[1 - mine];
  return opponent.userId === null
    ? { type: 'guest' as const, username: '', guestName: opponent.name }
    : { type: 'user' as const, username: opponent.name, guestName: '' };
}

// A server rendered form can be filled in before its scripts load, which then resets the choices
export const ssr = false;

export const load: PageServerLoad = async ({ locals, url }) => {
  if (!locals.user) redirect(303, '/login');

  const from = url.searchParams.get('from');
  let previous = null;
  if (from && locals.db) {
    try {
      previous = await previousOpponent(locals.db, from, locals.user.id);
    } catch (err) {
      console.error('Failed to read previous match:', err);
    }
  }
  return { previous };
};

export const actions: Actions = {
  default: async ({ request, locals, platform }) => {
    if (!locals.user) redirect(303, '/login');

    const data = await request.formData();
    const field = (name: string) => String(data.get(name) ?? '');
    const values = {
      type: field('type'),
      username: field('username'),
      guestName: field('guestName'),
      breaker: field('breaker'),
    };
    const invalid = (status: number, error: string) => fail(status, { ...values, error });
    const unavailable = () => invalid(503, 'Could not create the game, try again later');

    let opponent: Opponent;
    if (values.type === 'user') opponent = { type: 'user', username: values.username };
    else if (values.type === 'guest') opponent = { type: 'guest', name: values.guestName };
    else return invalid(400, 'Choose who you are playing');
    if (values.breaker !== 'me' && values.breaker !== 'opponent') {
      return invalid(400, 'Choose who breaks off');
    }

    const store = getGameStore(platform);
    if (!locals.db || !store) return unavailable();

    let result;
    try {
      result = await createMatch(locals.db, store, locals.user, opponent, values.breaker === 'me');
    } catch (err) {
      console.error('Failed to create match:', err);
      return unavailable();
    }
    if (!result.ok) return invalid(400, result.error);

    redirect(303, `/game/${result.gameId}`);
  },
};
