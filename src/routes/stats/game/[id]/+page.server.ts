import { error, redirect } from '@sveltejs/kit';
import { getMatch } from '$lib/server/matches';
import { readStats, requireUser } from '$lib/server/require-user';
import { getHeadToHead } from '$lib/server/stats';
import { opponentHref, type Opponent } from '$lib/stats';
import type { PageServerLoad } from './$types';

// Where the game over screen links to: the head to head with the opponent of this game
export const load: PageServerLoad = async ({ locals, params }) => {
  const { db, user } = requireUser(locals);
  const match = await readStats(() => getMatch(db, params.id));
  const mine = match?.players.findIndex((player) => player.userId === user.id);
  if (!match || mine === undefined || mine < 0) error(404, 'You have not played that game');

  const { userId, name } = match.players[1 - mine];
  const opponent: Opponent = { type: userId === null ? 'guest' : 'user', name };
  if (match.completedAt !== null) redirect(303, opponentHref(opponent));

  // The result may still be on its way, don't answer with a page which leaves it out
  const earlier = await readStats(() => getHeadToHead(db, user.id, opponent.type, name));
  return { opponent: name, earlier: earlier ? opponentHref(opponent) : null };
};
