import { redirect } from '@sveltejs/kit';
import { submitAuthForm } from '$lib/server/auth-form';
import { signUp } from '$lib/server/users';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.user) redirect(303, '/');
};

export const actions: Actions = {
  default: (event) => submitAuthForm(event, signUp),
};
