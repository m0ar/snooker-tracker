import { describe, expect, it } from 'vitest';
import * as login from './login/+page.server';
import * as newMatch from './match/new/+page.server';
import * as signup from './signup/+page.server';

describe('pages with form choices', () => {
  // Server rendered, what is chosen before the scripts load is lost
  it.each([
    ['/match/new', newMatch],
    ['/login', login],
    ['/signup', signup],
  ])('do not render %s on the server', (_, page) => {
    expect(page.ssr).toBe(false);
  });
});
