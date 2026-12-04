import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = ({ locals, setHeaders }) => {
  setHeaders({
    'cache-control': 'private, no-store',
    vary: 'Cookie',
  });
  return {
    user: locals.user ? { id: locals.user.id, username: locals.user.username } : null,
  };
};
