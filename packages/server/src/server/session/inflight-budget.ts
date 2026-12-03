export const DEFAULT_MAX_SESSION_INFLIGHT_REQUESTS = 256;
// 2x the host-link cap (4x256) so one saturated link cannot exhaust the owner budget
// shared by all local clients; healthy peaks were <=43, floods 6.5k-13k.
export const DEFAULT_MAX_PRINCIPAL_INFLIGHT_REQUESTS = 2048;

export type InflightTier = "ordinary" | "answer" | "control";

// Answers get half the reserve so they cannot starve cancellation and teardown.
export function inflightCeiling(cap: number, tier: InflightTier): number {
  if (tier === "control") return cap * 2;
  return tier === "answer" ? cap + Math.floor(cap / 2) : cap;
}

export class InflightBudget {
  private inflight = 0;

  constructor(
    readonly cap: number,
    private readonly onIdle?: () => void,
  ) {}

  get idle(): boolean {
    return this.inflight === 0;
  }

  get atCapacity(): boolean {
    return this.inflight >= this.cap;
  }

  tryAcquire(tier: InflightTier = "ordinary"): boolean {
    if (this.inflight >= inflightCeiling(this.cap, tier)) return false;
    this.inflight++;
    return true;
  }

  release(): void {
    this.inflight--;
    if (this.idle) this.onIdle?.();
  }
}
