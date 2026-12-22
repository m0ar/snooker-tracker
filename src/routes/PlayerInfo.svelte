<script lang="ts">
  import { playerName } from '$lib/state-utils';
  import type { Player } from '$lib/types';

  const { playerId, name, isPlaying, score } = $props<{
    playerId: Player;
    name?: string;
    isPlaying: boolean;
    score: number;
  }>();
</script>

<div
  class="min-w-0 rounded-lg border-2 p-3 text-center transition-all duration-200 ease-in-out"
  class:max-w-[38%]={name}
  class:border-transparent={!isPlaying}
  class:border-blue-500={isPlaying}
  class:bg-blue-50={isPlaying}
  class:shadow-md={isPlaying}
>
  <div class="truncate text-xl font-bold" class:text-blue-600={isPlaying} title={name}>
    {name ?? playerName(playerId)}
  </div>
  <div class="text-3xl">{score}</div>
</div>
