/**
 * Perishability, FIFO issue, and the storage that constrains both.
 *
 * EOQ answers "how much is cheapest to order" and is silent on whether the stock survives long
 * enough to be used, or fits in the building. Both constraints routinely bind harder than cost, and
 * both are invisible in a cost curve:
 *
 *   * A twelve-week economic order of something with an eight-week shelf life guarantees waste. The
 *     cheapest order quantity is not the cheapest outcome.
 *   * An order that does not fit means either a second storage location at short notice or stock
 *     outside in the weather. Volume, not money, decides that one.
 *
 * FIFO is implemented as an actual issue simulation rather than a policy label, because the number
 * people want — how much will expire before we use it — only falls out of walking the batches.
 */

export interface Batch {
  batchId: string;
  quantity: number;
  /** When it was received, for FIFO ordering. */
  receivedAt: Date;
  /** Null for goods that do not perish. */
  expiresAt: Date | null;
}

export interface IssuePlan {
  /** Batches to draw from, in the order they should be issued. */
  issues: Array<{ batchId: string; quantity: number; expiresAt: Date | null }>;
  /** Demand that could not be met from stock. */
  shortfall: number;
  /** Stock that will expire before it can be issued at this demand rate. */
  expiredQuantity: number;
  expiredBatches: string[];
}

function requirePositive(label: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be positive (received ${value}).`);
}

/**
 * Walk the batches oldest first and work out what actually gets issued, what runs short, and what
 * expires on the shelf.
 *
 * FIFO is the right default for anything that perishes, and the ordering is by **receipt date**,
 * not expiry. Issuing by expiry (FEFO) rescues more stock and is a different policy with different
 * traceability consequences, so it is not silently substituted here.
 */
export function planFifoIssue(
  batches: readonly Batch[],
  demandPerDay: number,
  horizonDays: number,
  asOf: Date = new Date(),
): IssuePlan {
  requirePositive("demandPerDay", demandPerDay);
  requirePositive("horizonDays", horizonDays);

  const ordered = [...batches].sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime());
  const issues: IssuePlan["issues"] = [];
  const expiredBatches: string[] = [];
  let expiredQuantity = 0;
  let remainingDemand = demandPerDay * horizonDays;
  let dayPointer = 0;

  for (const batch of ordered) {
    if (batch.quantity <= 0) continue;

    // The day this batch would start being issued, given everything ahead of it in the queue.
    const startDay = dayPointer;
    const daysToConsume = batch.quantity / demandPerDay;
    const expiryDay =
      batch.expiresAt === null
        ? Number.POSITIVE_INFINITY
        : (batch.expiresAt.getTime() - asOf.getTime()) / 86_400_000;

    if (expiryDay <= startDay) {
      // Already expired, or expires before the queue reaches it: none of it can be used.
      expiredQuantity += batch.quantity;
      expiredBatches.push(batch.batchId);
      continue;
    }

    const usableDays = Math.min(daysToConsume, expiryDay - startDay, Math.max(horizonDays - startDay, 0));
    const usableQuantity = Math.min(batch.quantity, usableDays * demandPerDay, remainingDemand);

    if (usableQuantity > 0) {
      issues.push({ batchId: batch.batchId, quantity: usableQuantity, expiresAt: batch.expiresAt });
      remainingDemand -= usableQuantity;
      dayPointer += usableQuantity / demandPerDay;
    }

    // Whatever is left in a perishable batch when its expiry passes is waste.
    const leftover = batch.quantity - usableQuantity;
    if (leftover > 0 && expiryDay < Number.POSITIVE_INFINITY && expiryDay - startDay < daysToConsume) {
      expiredQuantity += leftover;
      expiredBatches.push(batch.batchId);
    }

    if (remainingDemand <= 0) break;
  }

  return {
    issues,
    shortfall: Math.max(remainingDemand, 0),
    expiredQuantity,
    expiredBatches,
  };
}

export interface ShelfLifeInput {
  /** The economic order quantity, before perishability is considered. */
  orderQuantity: number;
  demandPerDay: number;
  /** Total shelf life from manufacture, in days. */
  shelfLifeDays: number;
  /** Shelf life already used up in transit and at the supplier. */
  ageOnArrivalDays?: number;
  /** Many buyers refuse stock with less than this fraction of life left. */
  minimumRemainingFraction?: number;
}

export interface ShelfLifeResult {
  /** Days of usable life once it arrives. */
  usableLifeDays: number;
  /** The largest order that can be consumed before it expires. */
  maximumViableQuantity: number;
  /** True when the economic quantity would outlive its own shelf life. */
  exceedsShelfLife: boolean;
  /** Units that would expire unused if the economic quantity were ordered anyway. */
  wasteIfOrdered: number;
  /** What to order instead. */
  recommendedQuantity: number;
  /** Orders a year at the recommended quantity. */
  ordersPerYear: number;
}

/**
 * Cap an order quantity at what can actually be consumed in its shelf life.
 *
 * `ageOnArrivalDays` matters more than people expect: goods that spend three weeks on a ship arrive
 * with three weeks gone, and a quantity sized against the full shelf life is already wrong on the
 * day it lands.
 */
export function shelfLifeConstraint(input: ShelfLifeInput): ShelfLifeResult {
  requirePositive("orderQuantity", input.orderQuantity);
  requirePositive("demandPerDay", input.demandPerDay);
  requirePositive("shelfLifeDays", input.shelfLifeDays);

  const age = input.ageOnArrivalDays ?? 0;
  const reserve = (input.minimumRemainingFraction ?? 0) * input.shelfLifeDays;
  const usableLifeDays = Math.max(input.shelfLifeDays - age - reserve, 0);
  const maximumViableQuantity = usableLifeDays * input.demandPerDay;

  const exceeds = input.orderQuantity > maximumViableQuantity;
  const recommended = exceeds ? maximumViableQuantity : input.orderQuantity;

  return {
    usableLifeDays,
    maximumViableQuantity,
    exceedsShelfLife: exceeds,
    wasteIfOrdered: exceeds ? input.orderQuantity - maximumViableQuantity : 0,
    recommendedQuantity: recommended,
    ordersPerYear: recommended === 0 ? Number.POSITIVE_INFINITY : (input.demandPerDay * 365) / recommended,
  };
}

export interface StorageInput {
  orderQuantity: number;
  /** Cubic metres per unit, as stored (including pallet overhead). */
  unitVolumeM3: number;
  /** Usable storage volume, not gross building volume. */
  availableVolumeM3: number;
  /** Volume already committed to other stock. */
  occupiedVolumeM3?: number;
  /** Kilograms per unit, where the floor loading binds before the volume does. */
  unitWeightKg?: number;
  maximumWeightKg?: number;
}

export interface StorageResult {
  requiredVolumeM3: number;
  freeVolumeM3: number;
  fits: boolean;
  /** The largest order the space allows. */
  maximumQuantityByVolume: number;
  maximumQuantityByWeight: number | null;
  /** Whichever constraint binds first. */
  bindingConstraint: "volume" | "weight" | "none";
  maximumQuantity: number;
  utilisationAfterReceipt: number;
}

/**
 * Whether an order physically fits, by volume and by floor loading.
 *
 * Weight is checked separately because it binds first for dense goods — steel, castings, batteries
 * — where a warehouse runs out of permitted load long before it runs out of cubic metres. Reporting
 * which constraint binds matters: more racking fixes one and not the other.
 */
export function storageConstraint(input: StorageInput): StorageResult {
  requirePositive("orderQuantity", input.orderQuantity);
  requirePositive("unitVolumeM3", input.unitVolumeM3);
  requirePositive("availableVolumeM3", input.availableVolumeM3);

  const occupied = input.occupiedVolumeM3 ?? 0;
  const free = Math.max(input.availableVolumeM3 - occupied, 0);
  const requiredVolume = input.orderQuantity * input.unitVolumeM3;
  const maxByVolume = free / input.unitVolumeM3;

  const maxByWeight =
    input.unitWeightKg !== undefined && input.maximumWeightKg !== undefined && input.unitWeightKg > 0
      ? input.maximumWeightKg / input.unitWeightKg
      : null;

  const maximumQuantity = maxByWeight === null ? maxByVolume : Math.min(maxByVolume, maxByWeight);
  const binding =
    input.orderQuantity <= maximumQuantity
      ? ("none" as const)
      : maxByWeight !== null && maxByWeight < maxByVolume
        ? ("weight" as const)
        : ("volume" as const);

  return {
    requiredVolumeM3: requiredVolume,
    freeVolumeM3: free,
    fits: input.orderQuantity <= maximumQuantity,
    maximumQuantityByVolume: maxByVolume,
    maximumQuantityByWeight: maxByWeight,
    bindingConstraint: binding,
    maximumQuantity,
    utilisationAfterReceipt:
      input.availableVolumeM3 === 0 ? 1 : (occupied + requiredVolume) / input.availableVolumeM3,
  };
}

export interface ConstrainedOrderInput {
  economicOrderQuantity: number;
  demandPerDay: number;
  shelfLife?: Omit<ShelfLifeInput, "orderQuantity" | "demandPerDay">;
  storage?: Omit<StorageInput, "orderQuantity">;
  /** Supplier minimum or pack size. */
  minimumOrderUnits?: number;
}

export interface ConstrainedOrderResult {
  economicOrderQuantity: number;
  recommendedQuantity: number;
  /** Which limit decided the answer. */
  bindingConstraint: "economic" | "shelf_life" | "storage_volume" | "storage_weight" | "supplier_minimum";
  /** Every constraint and the quantity it permits, for the argument with the supplier. */
  limits: Array<{ constraint: string; maximumQuantity: number }>;
  /** True when the supplier minimum exceeds what can be stored or used — a real conflict. */
  infeasible: boolean;
  warnings: string[];
}

/**
 * Reconcile the economic quantity with the physical ones.
 *
 * The cheapest order is an upper bound on sense, not a decision: shelf life and storage can only
 * reduce it. When a supplier's minimum exceeds what can be stored or consumed, that is a conflict
 * no arithmetic resolves, so it is reported as infeasible rather than quietly rounded away.
 */
export function constrainedOrderQuantity(input: ConstrainedOrderInput): ConstrainedOrderResult {
  requirePositive("economicOrderQuantity", input.economicOrderQuantity);

  const limits: Array<{ constraint: string; maximumQuantity: number }> = [
    { constraint: "economic", maximumQuantity: input.economicOrderQuantity },
  ];
  const warnings: string[] = [];

  if (input.shelfLife !== undefined) {
    const shelf = shelfLifeConstraint({
      ...input.shelfLife,
      orderQuantity: input.economicOrderQuantity,
      demandPerDay: input.demandPerDay,
    });
    limits.push({ constraint: "shelf_life", maximumQuantity: shelf.maximumViableQuantity });
    if (shelf.exceedsShelfLife) {
      warnings.push(
        `The economic quantity outlives its shelf life: ${Math.round(shelf.wasteIfOrdered)} units would expire unused.`,
      );
    }
  }

  if (input.storage !== undefined) {
    const storage = storageConstraint({ ...input.storage, orderQuantity: input.economicOrderQuantity });
    limits.push({ constraint: "storage_volume", maximumQuantity: storage.maximumQuantityByVolume });
    if (storage.maximumQuantityByWeight !== null) {
      limits.push({ constraint: "storage_weight", maximumQuantity: storage.maximumQuantityByWeight });
    }
    if (!storage.fits) {
      warnings.push(`The economic quantity does not fit: ${storage.bindingConstraint} is the binding limit.`);
    }
  }

  const tightest = limits.reduce((lowest, limit) =>
    limit.maximumQuantity < lowest.maximumQuantity ? limit : lowest,
  );

  const minimum = input.minimumOrderUnits ?? 0;
  const infeasible = minimum > tightest.maximumQuantity;
  if (infeasible) {
    warnings.push(
      `The supplier minimum of ${minimum} exceeds what ${tightest.constraint.replace(/_/g, " ")} allows ` +
        `(${Math.floor(tightest.maximumQuantity)}). Negotiate the minimum, find storage, or accept the waste — ` +
        `this is not an arithmetic problem.`,
    );
  }

  return {
    economicOrderQuantity: input.economicOrderQuantity,
    recommendedQuantity: infeasible ? minimum : Math.min(tightest.maximumQuantity, input.economicOrderQuantity),
    bindingConstraint: infeasible ? "supplier_minimum" : (tightest.constraint as ConstrainedOrderResult["bindingConstraint"]),
    limits,
    infeasible,
    warnings,
  };
}
