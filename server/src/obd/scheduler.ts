/**
 * Smooth weighted round-robin (the nginx algorithm), spike §3
 * (docs/history/spikes/2026-12-05-obd-logging-location-dashboard.md): each pick adds every key's weight
 * to its credit, takes the key with most credit (the first listed on a tie) and charges it the
 * total. A key of weight w gets w/Σw of the picks, spread evenly (4:2:1 gives A B A C A B A).
 */
export class WeightedScheduler {
  private readonly weights: [string, number][];
  private readonly credit = new Map<string, number>();
  private readonly total: number;

  constructor(weights: Record<string, number>) {
    this.weights = Object.entries(weights);
    if (this.weights.length === 0) throw new Error("WeightedScheduler needs at least one key");
    for (const [k, w] of this.weights) {
      if (!Number.isFinite(w) || w <= 0) throw new Error(`WeightedScheduler: weight of ${k} must be a positive number`);
      this.credit.set(k, 0);
    }
    this.total = this.weights.reduce((a, [, w]) => a + w, 0);
  }

  next(): string {
    let best = "";
    let bestC = -Infinity;
    for (const [k, w] of this.weights) {
      const c = (this.credit.get(k) ?? 0) + w;
      this.credit.set(k, c);
      if (c > bestC) {
        bestC = c;
        best = k;
      }
    }
    this.credit.set(best, bestC - this.total);
    return best;
  }
}
