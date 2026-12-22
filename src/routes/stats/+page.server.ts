import { readStats, requireUser } from '$lib/server/require-user';
import { getOpponents } from '$lib/server/stats';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  const { db, user } = requireUser(locals);
  return { opponents: await readStats(() => getOpponents(db, user.id)) };
};
