import { it } from 'vitest';
import { WorldGraph, type EdgeInput } from '../world/graph';
import { road, MAIN, MINOR } from '../traffic/testgraph';
import { buildRules } from './ruleset';
import { regionAt } from './region';
it('bench', () => {
  const g = new WorldGraph(); const E: EdgeInput[] = [];
  const N = 40, D = 60;
  for (let i = 0; i < N; i++) for (let j = 0; j < N - 1; j++) {
    E.push(road(i * D, j * D, i * D, (j + 1) * D, i % 5 === 0 ? MAIN : MINOR));
    E.push(road(j * D, i * D, (j + 1) * D, i * D, i % 7 === 0 ? { ...MAIN, rank: 4 } : MINOR));
  }
  g.addEdges('a', E);
  for (let k = 0; k < 5; k++) {
    const R = buildRules({ graph: g, region: regionAt(46.75, 7.63), leftHand: false, nodes: [], ways: [], tileMode: () => 'guess', maxPosts: 1100 });
    console.log('BENCH', g.edges.size, R.stats.ms, JSON.stringify(R.stats.stages), R.stats.posts, R.stats.approaches);
  }
});
