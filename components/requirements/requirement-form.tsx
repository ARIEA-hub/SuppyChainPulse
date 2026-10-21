"use client";

/**
 * Writing down what is needed.
 *
 * The hard part of this form is the specification: each attribute carries a comparator and a typed
 * value, and the shape of the value depends on the comparator. Rather than make somebody learn
 * that, the form offers one row per attribute and changes the value fields to suit — "at least"
 * asks for a number and a unit, "one of" asks for a list, "within" asks for two numbers.
 *
 * Two things it refuses to let somebody do, because both produce a requirement that looks fine and
 * matches wrongly:
 *
 *   * **Submit with no attributes.** A requirement with no specification matches every supplier
 *     equally, which is indistinguishable from matching none of them.
 *   * **Use a unit the system cannot convert.** A supplier quoting litres a minute against a
 *     requirement in cubic metres an hour must compare equal; an unrecognised unit silently breaks
 *     that, so the field says so while it is being typed.
 */
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { isKnownUnit } from "@/lib/products/units";

type Comparator = "equals" | "at_least" | "at_most" | "within" | "one_of" | "includes_all";

interface AttributeDraft {
  id: number;
  key: string;
  label: string;
  comparator: Comparator;
  severity: "blocking" | "advisory";
  numberValue: string;
  minValue: string;
  maxValue: string;
  unit: string;
  listValue: string;
  textValue: string;
  boolValue: boolean;
  tolerance: string;
}

const COMPARATOR_LABEL: Record<Comparator, string> = {
  at_least: "at least (capacity, rating)",
  at_most: "no more than (weight, power draw)",
  within: "within a range",
  equals: "exactly",
  one_of: "one of (grades, finishes)",
  includes_all: "includes all of (certifications)",
};

/** Starter rows, so the first requirement is not a blank page. */
function blankAttribute(id: number): AttributeDraft {
  return {
    id,
    key: "",
    label: "",
    comparator: "at_least",
    severity: "blocking",
    numberValue: "",
    minValue: "",
    maxValue: "",
    unit: "",
    listValue: "",
    textValue: "",
    boolValue: true,
    tolerance: "",
  };
}

function slugify(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function usesNumber(comparator: Comparator): boolean {
  return comparator === "at_least" || comparator === "at_most" || comparator === "equals";
}

export interface PolicyChoice {
  id: string;
  policyCode: string;
  title: string;
  enforcementDate: string;
}

export function RequirementForm({
  signedInAs,
  canSource,
  policies,
}: {
  signedInAs: string;
  canSource: boolean;
  policies: PolicyChoice[];
}) {
  const router = useRouter();
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const [quantity, setQuantity] = useState("");
  const [neededBy, setNeededBy] = useState("");
  const [policyId, setPolicyId] = useState("");
  const [jurisdiction, setJurisdiction] = useState("");
  const [sourceNow, setSourceNow] = useState(canSource);
  const [attributes, setAttributes] = useState<AttributeDraft[]>([blankAttribute(1)]);
  const [nextId, setNextId] = useState(2);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; message: string } | null>(null);

  const update = (id: number, patch: Partial<AttributeDraft>) =>
    setAttributes((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const unitProblems = useMemo(
    () =>
      attributes.filter(
        (row) => row.unit.trim() !== "" && !isKnownUnit(row.unit.trim()),
      ),
    [attributes],
  );

  function toPayload() {
    return attributes
      .filter((row) => row.label.trim() !== "")
      .map((row) => {
        const unit = row.unit.trim() === "" ? undefined : row.unit.trim();
        const expected =
          row.comparator === "within"
            ? { type: "range" as const, min: Number(row.minValue), max: Number(row.maxValue), unit }
            : row.comparator === "one_of" || row.comparator === "includes_all"
              ? {
                  type: "list" as const,
                  values: row.listValue
                    .split(",")
                    .map((value) => value.trim())
                    .filter(Boolean),
                }
              : usesNumber(row.comparator) && row.numberValue.trim() !== ""
                ? { type: "number" as const, value: Number(row.numberValue), unit }
                : { type: "text" as const, value: row.textValue.trim() };

        return {
          key: row.key.trim() === "" ? slugify(row.label) : slugify(row.key),
          label: row.label.trim(),
          comparator: row.comparator,
          expected,
          severity: row.severity,
          ...(row.tolerance.trim() === "" ? {} : { tolerance: Number(row.tolerance) }),
        };
      });
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setOutcome(null);
    try {
      const payload = toPayload();
      if (payload.length === 0) {
        throw new Error("Add at least one attribute — a requirement with no specification matches nobody usefully.");
      }
      const response = await fetch("/api/requirements", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          label,
          description: description || undefined,
          attributes: payload,
          quantityUnits: quantity === "" ? undefined : Number(quantity),
          neededBy: neededBy === "" ? undefined : neededBy,
          regulatoryPolicyId: policyId === "" ? undefined : policyId,
          jurisdiction: jurisdiction || undefined,
          sourceNow,
        }),
      });
      const body = (await response.json()) as {
        requirementId?: string;
        error?: string;
        sourced?: { assessed: number; direct: number; adaptable: number; drafted: number };
      };
      if (!response.ok) throw new Error(body.error ?? `Save failed (${response.status})`);

      if (body.requirementId !== undefined) {
        router.push(`/requirements/${body.requirementId}`);
        return;
      }
      setOutcome({ ok: true, message: `Saved, recorded against ${signedInAs}.` });
    } catch (error) {
      setOutcome({ ok: false, message: error instanceof Error ? error.message : String(error) });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-sm font-semibold tracking-tight">What is needed</h2>
        <label className="block text-[12px]">
          Short name
          <input
            required
            value={label}
            placeholder="Chloride-service circulation pump"
            onChange={(event) => setLabel(event.target.value)}
            className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
          />
        </label>
        <label className="block text-[12px]">
          What it is for
          <textarea
            value={description}
            rows={2}
            onChange={(event) => setDescription(event.target.value)}
            className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
          />
        </label>

        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-[12px]">
            Quantity
            <input
              type="number"
              min={1}
              value={quantity}
              onChange={(event) => setQuantity(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Needed by
            <input
              type="date"
              value={neededBy}
              onChange={(event) => setNeededBy(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
          <label className="block text-[12px]">
            Jurisdiction
            <input
              value={jurisdiction}
              placeholder="US-FEDERAL"
              onChange={(event) => setJurisdiction(event.target.value)}
              className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
            />
          </label>
        </div>

        <label className="block text-[12px]">
          Driven by a regulation?
          <select
            value={policyId}
            onChange={(event) => setPolicyId(event.target.value)}
            className="mt-1 w-full rounded border bg-background px-2 py-1.5 text-sm"
          >
            <option value="">No — ordinary demand</option>
            {policies.map((policy) => (
              <option key={policy.id} value={policy.id}>
                {policy.policyCode} — {policy.title} (in force {policy.enforcementDate})
              </option>
            ))}
          </select>
          <span className="mt-0.5 block text-[11px] text-muted-foreground">
            Naming the rule changes the message: a deadline moves the whole market at once, and suppliers
            told early can prepare capacity instead of competing for it.
          </span>
        </label>
      </section>

      <section className="space-y-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-sm font-semibold tracking-tight">Specification</h2>
          <button
            type="button"
            onClick={() => {
              setAttributes((current) => [...current, blankAttribute(nextId)]);
              setNextId((id) => id + 1);
            }}
            className="rounded border px-2 py-1 text-[12px] hover:bg-muted"
          >
            Add attribute
          </button>
        </div>
        <p className="text-[12px] text-muted-foreground">
          Blocking attributes decide whether a supplier can make it; advisory ones only affect ranking.
          Units are converted, so quoting m³/h here matches a supplier quoting L/min.
        </p>

        {attributes.map((row) => (
          <div key={row.id} className="rounded border p-3">
            <div className="grid gap-2 sm:grid-cols-[2fr_2fr_1fr]">
              <label className="block text-[11px]">
                Attribute
                <input
                  value={row.label}
                  placeholder="Flow rate"
                  onChange={(event) => update(row.id, { label: event.target.value })}
                  className="mt-1 w-full rounded border bg-background px-2 py-1 text-sm"
                />
              </label>
              <label className="block text-[11px]">
                Must be
                <select
                  value={row.comparator}
                  onChange={(event) => update(row.id, { comparator: event.target.value as Comparator })}
                  className="mt-1 w-full rounded border bg-background px-2 py-1 text-sm"
                >
                  {(Object.keys(COMPARATOR_LABEL) as Comparator[]).map((comparator) => (
                    <option key={comparator} value={comparator}>
                      {COMPARATOR_LABEL[comparator]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-[11px]">
                Severity
                <select
                  value={row.severity}
                  onChange={(event) => update(row.id, { severity: event.target.value as "blocking" | "advisory" })}
                  className="mt-1 w-full rounded border bg-background px-2 py-1 text-sm"
                >
                  <option value="blocking">Blocking</option>
                  <option value="advisory">Advisory</option>
                </select>
              </label>
            </div>

            <div className="mt-2 grid gap-2 sm:grid-cols-[2fr_1fr_1fr]">
              {row.comparator === "within" ? (
                <div className="flex gap-2">
                  <input
                    type="number"
                    value={row.minValue}
                    placeholder="min"
                    onChange={(event) => update(row.id, { minValue: event.target.value })}
                    className="w-full rounded border bg-background px-2 py-1 text-sm"
                  />
                  <input
                    type="number"
                    value={row.maxValue}
                    placeholder="max"
                    onChange={(event) => update(row.id, { maxValue: event.target.value })}
                    className="w-full rounded border bg-background px-2 py-1 text-sm"
                  />
                </div>
              ) : row.comparator === "one_of" || row.comparator === "includes_all" ? (
                <input
                  value={row.listValue}
                  placeholder="SS316, SS316L"
                  onChange={(event) => update(row.id, { listValue: event.target.value })}
                  className="w-full rounded border bg-background px-2 py-1 text-sm"
                />
              ) : (
                <div className="flex gap-2">
                  <input
                    type="number"
                    value={row.numberValue}
                    placeholder="number"
                    onChange={(event) => update(row.id, { numberValue: event.target.value })}
                    className="w-full rounded border bg-background px-2 py-1 text-sm"
                  />
                  <input
                    value={row.textValue}
                    placeholder="or text"
                    onChange={(event) => update(row.id, { textValue: event.target.value })}
                    className="w-full rounded border bg-background px-2 py-1 text-sm"
                  />
                </div>
              )}

              {row.comparator !== "one_of" && row.comparator !== "includes_all" && (
                <label className="block text-[11px]">
                  <input
                    value={row.unit}
                    placeholder="m3/h"
                    onChange={(event) => update(row.id, { unit: event.target.value })}
                    className="w-full rounded border bg-background px-2 py-1 font-mono text-sm"
                  />
                  {row.unit.trim() !== "" && !isKnownUnit(row.unit.trim()) && (
                    <span className="text-[11px] text-red-600">
                      Not a unit this system can convert — it would compare the bare numbers.
                    </span>
                  )}
                </label>
              )}

              <button
                type="button"
                onClick={() => setAttributes((current) => current.filter((entry) => entry.id !== row.id))}
                className="self-start rounded border px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted"
              >
                Remove
              </button>
            </div>
          </div>
        ))}
      </section>

      {canSource && (
        <label className="flex items-start gap-2 text-[12px]">
          <input
            type="checkbox"
            checked={sourceNow}
            onChange={(event) => setSourceNow(event.target.checked)}
            className="mt-0.5"
          />
          <span>
            Assess the supplier base straight away, and draft the intimations. Nothing is sent — each draft
            still has to be approved.
          </span>
        </label>
      )}

      {outcome !== null && (
        <p
          className={`rounded border p-3 text-[13px] ${
            outcome.ok ? "border-emerald-500/40 bg-emerald-500/5" : "border-red-500/40 bg-red-500/5"
          }`}
        >
          {outcome.message}
        </p>
      )}

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={submitting || label.trim() === "" || unitProblems.length > 0}
          className="rounded bg-foreground px-4 py-2 text-sm text-background disabled:opacity-50"
        >
          {submitting ? "Saving…" : "Save requirement"}
        </button>
        {unitProblems.length > 0 && (
          <span className="text-[11px] text-red-600">
            Fix the unrecognised unit first — otherwise matching compares unconverted numbers.
          </span>
        )}
      </div>
    </form>
  );
}
