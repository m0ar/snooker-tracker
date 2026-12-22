import type { SafeUser } from '$lib/server/auth/types';
import type { HeadToHeadStatistics, PlayerMetrics, PlayerStatistics } from '$lib/statistics';
import type { D1Database } from '@cloudflare/workers-types';

interface MetricsRow {
  user_id?: string;
  games_played: number;
  wins: number;
  losses: number;
  cumulative_score: number;
  longest_pot_chain: number;
  highest_break: number;
}

const eligibleCompletedGame = `
  game.status = 'completed'
  AND typeof(game.opponent_accepted_at) = 'integer'
  AND game.opponent_accepted_at >= 0
  AND game.player_one_id <> game.player_two_id
  AND (game.creator_id = game.player_one_id OR game.creator_id = game.player_two_id)
  AND typeof(game.player_one_score) = 'integer' AND game.player_one_score >= 0
  AND typeof(game.player_two_score) = 'integer' AND game.player_two_score >= 0
  AND typeof(game.winner_slot) = 'integer' AND game.winner_slot IN (0, 1)
  AND typeof(game.winner_id) = 'text'
  AND game.winner_id = CASE game.winner_slot
    WHEN 0 THEN game.player_one_id ELSE game.player_two_id END
  AND CASE game.winner_slot
    WHEN 0 THEN game.player_one_score > game.player_two_score
    ELSE game.player_two_score > game.player_one_score END
  AND typeof(game.player_one_longest_pot_chain) = 'integer'
  AND game.player_one_longest_pot_chain >= 0
  AND typeof(game.player_two_longest_pot_chain) = 'integer'
  AND game.player_two_longest_pot_chain >= 0
  AND typeof(game.player_one_highest_break) = 'integer'
  AND game.player_one_highest_break >= 0
  AND typeof(game.player_two_highest_break) = 'integer'
  AND game.player_two_highest_break >= 0
  AND typeof(game.completed_at) = 'integer' AND game.completed_at >= 0
  AND json_valid(game.state_json)
  AND json_extract(game.state_json, '$.isOver') IS 1
  AND json_extract(game.state_json, '$.winner') IS game.winner_slot
  AND json_extract(game.state_json, '$.scores[0]') IS game.player_one_score
  AND json_extract(game.state_json, '$.scores[1]') IS game.player_two_score
`;

const careerSql = `
  WITH appearances AS (
    SELECT
      game.player_one_id AS user_id,
      game.player_one_score AS score,
      game.player_one_longest_pot_chain AS longest_pot_chain,
      game.player_one_highest_break AS highest_break,
      game.winner_id
    FROM tracked_games AS game INDEXED BY tracked_games_player_one_history_idx
    WHERE game.player_one_id = ?
      AND (${eligibleCompletedGame})
    UNION ALL
    SELECT
      game.player_two_id AS user_id,
      game.player_two_score AS score,
      game.player_two_longest_pot_chain AS longest_pot_chain,
      game.player_two_highest_break AS highest_break,
      game.winner_id
    FROM tracked_games AS game INDEXED BY tracked_games_player_two_history_idx
    WHERE game.player_two_id = ?
      AND (${eligibleCompletedGame})
  )
  SELECT
    COUNT(*) AS games_played,
    COALESCE(SUM(CASE WHEN winner_id = user_id THEN 1 ELSE 0 END), 0) AS wins,
    COALESCE(SUM(CASE WHEN winner_id <> user_id THEN 1 ELSE 0 END), 0) AS losses,
    COALESCE(SUM(score), 0) AS cumulative_score,
    COALESCE(MAX(longest_pot_chain), 0) AS longest_pot_chain,
    COALESCE(MAX(highest_break), 0) AS highest_break
  FROM appearances
`;

const headToHeadSql = `
  WITH eligible AS (
    SELECT game.*
    FROM tracked_games AS game
    WHERE (${eligibleCompletedGame})
      AND (
        (game.player_one_id = ? AND game.player_two_id = ?)
        OR (game.player_one_id = ? AND game.player_two_id = ?)
      )
  ), appearances AS (
    SELECT
      player_one_id AS user_id,
      player_one_score AS score,
      player_one_longest_pot_chain AS longest_pot_chain,
      player_one_highest_break AS highest_break,
      winner_id
    FROM eligible
    UNION ALL
    SELECT
      player_two_id AS user_id,
      player_two_score AS score,
      player_two_longest_pot_chain AS longest_pot_chain,
      player_two_highest_break AS highest_break,
      winner_id
    FROM eligible
  )
  SELECT
    user_id,
    COUNT(*) AS games_played,
    SUM(CASE WHEN winner_id = user_id THEN 1 ELSE 0 END) AS wins,
    SUM(CASE WHEN winner_id <> user_id THEN 1 ELSE 0 END) AS losses,
    SUM(score) AS cumulative_score,
    MAX(longest_pot_chain) AS longest_pot_chain,
    MAX(highest_break) AS highest_break
  FROM appearances
  GROUP BY user_id
`;

function zeroMetrics(): PlayerMetrics {
  return {
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    cumulativeScore: 0,
    longestPotChain: 0,
    highestBreak: 0,
  };
}

function safeInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid statistics aggregate: ${name}`);
  }
  return value;
}

function metricsFromRow(row: MetricsRow): PlayerMetrics {
  const metrics = {
    gamesPlayed: safeInteger(row.games_played, 'games played'),
    wins: safeInteger(row.wins, 'wins'),
    losses: safeInteger(row.losses, 'losses'),
    cumulativeScore: safeInteger(row.cumulative_score, 'cumulative score'),
    longestPotChain: safeInteger(row.longest_pot_chain, 'longest pot chain'),
    highestBreak: safeInteger(row.highest_break, 'highest break'),
  };
  if (metrics.gamesPlayed !== metrics.wins + metrics.losses) {
    throw new Error('Invalid statistics aggregate: outcomes');
  }
  return metrics;
}

function playerStatistics(user: SafeUser, metrics: PlayerMetrics): PlayerStatistics {
  return {
    user: { id: user.id, username: user.username },
    metrics,
  };
}

export async function getCareerStatistics(
  database: D1Database,
  user: SafeUser,
): Promise<PlayerStatistics> {
  const row = await database.prepare(careerSql).bind(user.id, user.id).first<MetricsRow>();
  if (!row) throw new Error('Statistics aggregate returned no row');
  return playerStatistics(user, metricsFromRow(row));
}

export async function getHeadToHeadStatistics(
  database: D1Database,
  currentUser: SafeUser,
  opponent: SafeUser,
): Promise<HeadToHeadStatistics> {
  if (currentUser.id === opponent.id) throw new Error('Head-to-head players must be different');
  const result = await database
    .prepare(headToHeadSql)
    .bind(currentUser.id, opponent.id, opponent.id, currentUser.id)
    .all<MetricsRow>();
  const rows = new Map((result.results ?? []).map((row) => [row.user_id, row]));
  const currentMetrics = rows.has(currentUser.id)
    ? metricsFromRow(rows.get(currentUser.id) as MetricsRow)
    : zeroMetrics();
  const opponentMetrics = rows.has(opponent.id)
    ? metricsFromRow(rows.get(opponent.id) as MetricsRow)
    : zeroMetrics();
  if (currentMetrics.gamesPlayed !== opponentMetrics.gamesPlayed) {
    throw new Error('Invalid head-to-head aggregate: mismatched game counts');
  }
  return {
    gamesPlayed: currentMetrics.gamesPlayed,
    players: [
      playerStatistics(currentUser, currentMetrics),
      playerStatistics(opponent, opponentMetrics),
    ],
  };
}

export async function getMatchupStatistics(
  database: D1Database,
  currentUser: SafeUser,
  opponent: SafeUser,
): Promise<{
  current: PlayerStatistics;
  opponent: PlayerStatistics;
  headToHead: HeadToHeadStatistics;
}> {
  const [current, opponentCareer, headToHead] = await Promise.all([
    getCareerStatistics(database, currentUser),
    getCareerStatistics(database, opponent),
    getHeadToHeadStatistics(database, currentUser, opponent),
  ]);
  return { current, opponent: opponentCareer, headToHead };
}
