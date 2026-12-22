// Statistics of finished frames, as seen by one of the players

export type OpponentType = 'user' | 'guest';

export interface Opponent {
  type: OpponentType;
  name: string;
}

export interface OpponentRecord extends Opponent {
  played: number;
  won: number;
}

export interface SideTotals {
  won: number;
  points: number;
  highestBreak: number;
  // Most pots in a row
  longestChain: number;
}

export interface Frame {
  gameId: string;
  completedAt: number;
  won: boolean;
  score: number;
  opponentScore: number;
}

export interface HeadToHead {
  opponent: Opponent;
  played: number;
  you: SideTotals;
  them: SideTotals;
  recent: Frame[];
}

// The name goes in the query, as a guest name such as `..` or `a/b` is no good in a path
export const opponentHref = ({ type, name }: Opponent) =>
  `/stats/${type}?name=${encodeURIComponent(name)}`;

export const winRate = (won: number, played: number) =>
  played > 0 ? `${Math.round((100 * won) / played)}%` : '–';

export const pointsPerFrame = (points: number, played: number) =>
  played > 0 ? (points / played).toFixed(1) : '–';
