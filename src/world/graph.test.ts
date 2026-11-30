import { describe, expect, it } from 'vitest';
import { WorldGraph, type EdgeInput, type EdgePoint } from './graph';

function edge(pts: number[], extra: Partial<EdgeInput> = {}): EdgeInput {
  return {
    cls: 'minor',
    kind: 'road',
    subclass: '',
    name: 'Test',
    oneway: false,
    roundabout: false,
    brunnel: 'none',
    halfWidth: 3,
    lanes: 1,
    speed: 13,
    rank: 3,
    points: new Float32Array(pts),
    borderA: false,
    borderB: false,
    ...extra,
  };
}

describe('WorldGraph', () => {
  it('welds endpoints into junction nodes and removes groups cleanly', () => {
    const g = new WorldGraph();
    // a T junction at (100,0): west arm, east arm (to the chunk border at x=200), south arm
    g.addEdges('a', [
      edge([0, 10, 0, 50, 10, 0, 100, 10, 0]),
      edge([100, 10, 0, 200, 10, 0], { borderB: true }),
      edge([100, 10, 0.3, 100, 10, 80]),
    ]);
    expect(g.edges.size).toBe(3);
    expect(g.nodes.size).toBe(4);
    const junction = [...g.nodes.values()].find((n) => n.edges.length === 3)!;
    expect(junction).toBeTruthy();
    const borderNode = [...g.nodes.values()].find((n) => Math.abs(n.x - 200) < 1)!;
    expect(borderNode.open).toBe(true);

    // neighbouring chunk continues the east arm → the border node becomes a plain joint
    g.addEdges('b', [edge([200, 10, 0, 300, 10, 0], { borderA: true })]);
    expect(borderNode.edges.length).toBe(2);
    expect(borderNode.open).toBe(false);

    const far = [...g.edges.values()].find((e) => e.x[e.n - 1] === 300)!;
    g.removeEdges('b');
    expect(far.alive).toBe(false);
    expect(g.edges.size).toBe(3);
    expect(borderNode.open).toBe(true);
    expect(g.nearestEdge(280, 0, 10)).toBeNull();
  });

  it('pointAt offsets to the right of a→b and nearestEdge reports signed lateral', () => {
    const g = new WorldGraph();
    // heading north (-Z): right is east (+X)
    g.addEdges('a', [edge([0, 5, 0, 0, 6, -100])]);
    const e = [...g.edges.values()][0];
    const p: EdgePoint = { x: 0, y: 0, z: 0, tx: 0, tz: 0 };
    g.pointAt(e, 50, 2, p);
    expect(p.x).toBeCloseTo(2, 5);
    expect(p.z).toBeCloseTo(-50, 5);
    expect(p.y).toBeCloseTo(5.5, 5);
    expect(p.tz).toBeCloseTo(-1, 5);
    const hit = g.nearestEdge(1.5, -20, 10)!;
    expect(hit.edge).toBe(e);
    expect(hit.s).toBeCloseTo(20, 4);
    expect(hit.lateral).toBeCloseTo(1.5, 4);
    expect(g.nearestEdge(-1.5, -20, 10)!.lateral).toBeCloseTo(-1.5, 4);
    expect(g.edgesNear(0, -50, 30, [])).toEqual([e]);
  });
});
