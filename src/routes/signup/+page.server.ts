import { redirect } from '@sveltejs/kit';
import { submitAuthForm } from '$lib/server/auth-form';
import { signUp } from '$lib/server/users';
import type { Actions, PageServerLoad } from './$types';

// A server rendered form can be filled in before its scripts load, which then resets the choices
export const ssr = false;

export const load: PageServerLoad = async ({ locals }) => {
  if (locals.user) redirect(303, '/');
};

export const actions: Actions = {
  default: (event) => submitAuthForm(event, signUp),
};
