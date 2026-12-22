import { error } from '@sveltejs/kit';
import { unsavedState } from '$lib/api';

export const load = async ({ params, fetch }) => {
  if (params.id) {
    // Read before fetching, as a save may finish while the older game is on its way here
    const unsaved = unsavedState(params.id);
    const res = await fetch(`/api/game/${params.id}`);
    if (!res.ok) throw error(404, 'Game not found');
    return {
      initialState: { ...(await res.json()), ...unsaved },
    };
  }
  return { initialState: undefined };
};
