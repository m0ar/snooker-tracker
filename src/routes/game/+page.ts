import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

/** New games must be created by the authenticated server endpoint from the home setup. */
export const load: PageLoad = () => {
  redirect(307, '/');
};
