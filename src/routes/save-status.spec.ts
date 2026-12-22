import { render } from 'svelte/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { failedSaves, type FailedSave } from '$lib/api';
import EndgameScreen from './EndgameScreen.svelte';
import SaveStatus from './SaveStatus.svelte';
import { createInitialState } from '$lib/state-utils';

const page = vi.hoisted(() => ({ route: { id: '' as string }, params: {} as { id?: string } }));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  return { page: readable(page) };
});

const visit = (route: string, id?: string) => {
  page.route.id = route;
  page.params.id = id;
};
const fail = (...games: [string, number][]) =>
  failedSaves.set(
    Object.fromEntries(
      games.map(([gameId, status]): [string, FailedSave] => [
        gameId,
        { state: { gameId, events: [] }, status, retrying: false },
      ]),
    ),
  );
const html = () => render(SaveStatus).body.replace(/<!--.*?-->/g, '');
const text = () =>
  html()
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

beforeEach(() => fail());

describe('save status', () => {
  it('keeps an empty line of fixed height on the page of a game between players', () => {
    visit('/game/[id]', 'vs-game');

    expect(html()).toMatch(/class="[^"]*\bh-10\b/);
    expect(text()).toBe('');
    // Nothing on top of the page to catch taps
    expect(html()).not.toContain('sticky');

    fail(['vs-game', 500]);
    expect(html()).toMatch(/class="[^"]*\bh-10\b[^"]*\bsticky\b[^"]*\btop-0\b[^"]*\bz-10\b/);
    expect(text()).toBe('Not saved Retry');
  });

  it.each([
    ['/', undefined],
    ['/game/[id]', 'some-anonymous-game'],
    ['/match/new', undefined],
  ])('takes no room at %s %s without failures', (route, id) => {
    visit(route, id);

    expect(html()).toBe('');
  });

  it('offers to log in, and then retry, when signed out', () => {
    visit('/game/[id]', 'vs-game');
    fail(['vs-game', 401]);

    expect(text()).toBe('Not saved Log in Retry');
  });

  it('counts several games on one line', () => {
    visit('/game/[id]', 'vs-game');
    fail(['vs-game', 500], ['vs-other', 0]);

    expect(text()).toBe('2 games not saved Retry');
  });

  it('does not suggest that the game shown is the one not saved', () => {
    visit('/game/[id]', 'vs-game');
    fail(['vs-other', 500]);

    expect(text()).toBe('1 game not saved Retry');
  });
});

describe('statistics link on the game over screen', () => {
  it('is not preloaded', () => {
    const { body } = render(EndgameScreen, {
      props: {
        game: createInitialState(),
        events: [],
        statsHref: '/stats/game/vs-game',
        onUndo: () => {},
        onNewGame: () => {},
      },
    });

    expect(body).toMatch(/<a href="\/stats\/game\/vs-game" data-sveltekit-preload-data="off"/);
  });
});
