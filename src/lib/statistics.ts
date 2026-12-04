export interface SafeStatisticsUser {
  id: string;
  username: string;
}

export interface PlayerMetrics {
  gamesPlayed: number;
  wins: number;
  losses: number;
  cumulativeScore: number;
  longestPotChain: number;
  highestBreak: number;
}

export interface PlayerStatistics {
  user: SafeStatisticsUser;
  metrics: PlayerMetrics;
}

export interface HeadToHeadStatistics {
  gamesPlayed: number;
  players: [PlayerStatistics, PlayerStatistics];
}

export interface CareerStatisticsResponse {
  current: PlayerStatistics;
}

export interface MatchupStatisticsResponse extends CareerStatisticsResponse {
  opponent: PlayerStatistics;
  headToHead: HeadToHeadStatistics;
}

/**
 * Displays wins / games to one decimal place without relying on a floating-point ratio from the
 * API. A player with no completed games has an explicit 0% win rate.
 */
export function formatWinRate(metrics: Pick<PlayerMetrics, 'gamesPlayed' | 'wins'>): string {
  if (metrics.gamesPlayed === 0) return '0%';
  if (
    !Number.isSafeInteger(metrics.gamesPlayed) ||
    !Number.isSafeInteger(metrics.wins) ||
    metrics.gamesPlayed < 0 ||
    metrics.wins < 0 ||
    metrics.wins > metrics.gamesPlayed
  ) {
    return '—';
  }

  const games = BigInt(metrics.gamesPlayed);
  const roundedTenths = (BigInt(metrics.wins) * 1000n + games / 2n) / games;
  const whole = roundedTenths / 10n;
  const decimal = roundedTenths % 10n;
  return decimal === 0n ? `${whole}%` : `${whole}.${decimal}%`;
}
