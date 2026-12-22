import { error } from '@sveltejs/kit';
import { readStats, requireUser } from '$lib/server/require-user';
import { getHeadToHead } from '$lib/server/stats';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, params, url }) => {
  const { db, user } = requireUser(locals);
  const { type } = params;
  const name = url.searchParams.get('name');

  const stats =
    (type === 'user' || type === 'guest') && name
      ? await readStats(() => getHeadToHead(db, user.id, type, name))
      : null;
  // The same whether or not there is a user by that name
  if (!stats) error(404, 'No finished frames against that opponent');

  return { stats };
};
