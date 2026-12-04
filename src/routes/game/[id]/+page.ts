import { error } from '@sveltejs/kit';

export const load = async ({ params, fetch }) => {
  if (params.id) {
    const res = await fetch(`/api/game/${encodeURIComponent(params.id)}`);
    if (!res.ok) {
      const status = res.status >= 400 && res.status <= 599 ? res.status : 500;
      throw error(status, status === 404 ? 'Game not found' : 'Game could not be loaded');
    }
    return { initialState: await res.json() };
  }
  return { initialState: undefined };
};
