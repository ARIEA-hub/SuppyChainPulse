# Routing & Arbitrage Service

Multi-echelon trade route optimisation, landed-cost arbitrage, hedging and risk — the Phase 2
Python microservice (spec §3.4, §3.5, §7.2, §9). Serves the **Supply Chain Director / Quantitative
Analyst** persona.

## Quick start

```bash
python -m venv .venv
.venv/Scripts/pip install -e ".[dev]"      # POSIX: .venv/bin/pip
.venv/Scripts/python -m uvicorn app.main:app --reload --port 8000
```

Interactive OpenAPI 3.0 docs: <http://localhost:8000/docs>

`DATABASE_URL` is optional. Without it the service still works — every endpoint accepts the trade
network inline via the `graph` field. With it, the network is read from the `trade_nodes` and
`trade_lanes` tables the Next.js app owns.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/routes/arbitrage` | Rank indirect routes against the direct lane by exact landed cost |
| `POST` | `/routes/hedge` | Net landed cost, locked margin, VaR/ES under an FX + commodity hedge |
| `POST` | `/routes/qubo` | Build (and classically solve) the QUBO form of route selection |
| `POST` | `/analysis/bottlenecks` | Chokepoints, min-hop paths (BFS), compliance chains (DFS) |
| `GET` | `/health` | Liveness and database reachability |

## Layout

```
app/domain/     models, landed_cost, graph, yen, traversal, arbitrage, qubo   (pure, no I/O)
app/finance/    black_scholes, barrier, futures, var, hedging                  (pure, no I/O)
app/            config, db, schemas, main                                      (I/O and HTTP)
tests/          unit, property and integration suites
```

The `domain` and `finance` packages import nothing from `app.main` or `app.db`, so every algorithm
is testable without a database or an HTTP client.

## Where this departs from the spec's reference code (§7.2)

The reference in §7.2 is a sketch; four things in it do not survive contact with real trade data.

**1. Landed cost is path-dependent, not a sum of edge weights.**
The reference prices each lane with a constant `base_value = 100.0`. But customs value
*accumulates*: processing performed at an intermediate node is value added, so the duty base on
the next leg is larger than the value that left the origin. On the spec's own India → Mexico → USA
example the second leg clears at 106.00, not 100.00. A flat base understates multi-hop routes —
and multi-hop routes are the entire point of the feature.

**2. Ranking by a static weight ranks by a number nobody pays.**
Because true cost is path-dependent it cannot be expressed as fixed edge weights, so a
shortest-path algorithm cannot optimise it directly. Instead the search enumerates candidates with
Yen's algorithm over an *admissible lower bound* (one that can never exceed true cost), prices each
candidate exactly, and stops once the next candidate's bound is no better than the K-th best exact
cost. Nothing unexplored can beat the held set, so the result is the **true** top-K —
reported as `search.optimality: "proven"`. If the enumeration budget runs out first the response
says `"budget_exhausted"` instead of quietly returning something weaker. The guarantee is verified
in `tests/test_yen.py` against brute-force enumeration on the fixture corridor and on 20 randomly
generated networks.

**3. `nx.DiGraph` silently discards parallel lanes.**
Sea, air and rail between the same two facilities are different rows with different cost/transit
trade-offs, and the schema deliberately permits them. A `DiGraph` keeps only the last one. The
service holds a `MultiDiGraph` and chooses among parallel lanes per hop while pricing — which is
what lets a transit constraint switch a route from sea to air rather than declaring it infeasible.

**4. Cheapest is not always usable.**
A preferential tariff claimed out of an intermediate node is only earned if the goods were
substantially transformed there; transshipment alone does not confer origin. Routes that claim a
preferential rate without a recorded HS-code shift are flagged
`unsubstantiated_origin_claim` and set `requires_review`, and `best_option_index` skips them.
This is a screen for human review, not a legal determination — tune
`preferential_tariff_ceiling` for goods that are duty-free on an MFN basis.

## Financial modelling notes

**Barrier options** use the Reiner-Rubinstein closed forms for all eight single-barrier types.
They are verified two independent ways: the analytic identity `knock_in + knock_out == vanilla`
(exact to ~1e-14), and Monte Carlo with a Brownian-bridge continuity correction (`-m slow`).
Continuous monitoring is assumed; `discrete_barrier_adjustment` converts a daily-monitored barrier
to its continuous equivalent.

**A knock-out is not a cheaper vanilla.** It is cheaper precisely because it can fail in the
scenario it was bought to cover. When one is used, `worst_case_landed_cost` is `null` and
`locked_margin_pct` is omitted, because neither is bounded. At a realistic notional the difference
shows up in the tail, not at the threshold:

| Hedge | Premium | VaR 99% | ES 99% | Worst case |
| --- | --- | --- | --- | --- |
| Vanilla call | 3,940 | 47,917 | 47,917 | 1,201,857 |
| Knock-out | 3,460 | 47,917 | 51,787 | unbounded |

The vanilla caps the loss, so VaR and ES both sit on the cap. The knock-out matches it at the
threshold and is worse beyond it — which is why Expected Shortfall is reported alongside VaR.

**`parametric_var` and `monte_carlo_var` will not agree at long horizons, and which is
conservative depends on the direction of the exposure.** Delta-normal is symmetric; the simulation
is lognormal, so it is bounded at −100% on the downside and unbounded on the upside. At 20%
volatility over a year a *long* position's simulated VaR is 0.83x delta-normal, but a *cost*
exposure's is 1.21x. A procurement book is a cost exposure — it loses when the currency or
commodity rises — so **delta-normal understates a buyer's risk** and must not be presented as a
conservative bound. Both directions are pinned by tests.

## QUBO formulation and the quantum hand-off

Classical solvers are the production baseline; the QUBO layer exists so a hybrid or quantum
backend can be dropped in without re-deriving the model. `/routes/qubo` returns the formulation,
and with `include_ising` the exact shape an annealer or QAOA circuit consumes.

**Variables.** One binary `x_e` per lane — `problem.lanes[i]` names the lane behind variable `i`.

**Objective.** `sum_e w_e x_e`, with `w_e` the admissible lower-bound landed cost of that lane.

**Constraints.** Flow conservation at every node `v`, as a quadratic penalty:

```
lambda * ( sum_{e out of v} x_e  -  sum_{e into v} x_e  -  b_v )^2
b_v = +1 at the origin, -1 at the destination, 0 elsewhere
```

Expanding, and folding `x^2 = x` into the diagonal, gives the matrix returned by the endpoint.
`lambda` defaults above the cost of switching on every lane, so no infeasible assignment can
undercut a feasible one. Compliance is a second penalty charged to lanes entering a node that
lacks a required attribute.

**Energy.** `E(x) = sum_i Q[i,i] x_i + sum_{i<j} Q[i,j] x_i x_j + offset`.

**Ising form.** Substituting `x_i = (1 - s_i) / 2` for `s_i` in `{-1, +1}`:

```
h_i    = -Q_ii / 2 - (1/4) * sum_{j != i} Q_(ij)
J_ij   =  Q_ij / 4
offset = offset + sum_i Q_ii / 2 + sum_{i<j} Q_ij / 4
```

`h` becomes the local biases and `J` the coupler strengths; the offset is a constant a backend
neither sees nor needs. The mapping is exact and a test asserts
`ising.energy(s) == qubo.energy(x)` over random assignments.

**Scoring a quantum run.** `H_C` is diagonal in the computational basis — every operator in it
commutes — so its eigenvalues *are* the basis-state energies and a dense eigendecomposition would
cost `O(4^n)` to return what `hamiltonian_diagonal` gets in `O(2^n)`. That vector is the exact
reference: the optimum is its minimum, and a QAOA run's approximation ratio is
`<H_C> / min(diagonal)`.

**Classical baseline.** `solve_qubo` enumerates exhaustively to 20 variables and anneals beyond;
`ground_state_energy` gives the exact optimum for small instances. A test asserts the QUBO and the
route search find the same route, cross-validating two unrelated algorithms.

**When to use which.** For a single shortest path `/routes/arbitrage` is exact, faster, and
optimises true path-dependent cost that fixed QUBO coefficients cannot express. The QUBO earns its
place when the problem stops being one path — many shipments across a shared network under joint
capacity and content rules, which is the `2^N` search space the spec describes.

All financial outputs are model estimates under lognormal dynamics with constant volatility and
correlation. They are inputs to a decision, not dealable prices or a guaranteed worst case.

## Tests

```bash
.venv/Scripts/python -m pytest -m "not slow"    # fast suite
.venv/Scripts/python -m pytest -m slow          # Monte Carlo validation (~2 min)

# Database integration (needs `docker compose up -d` from the repo root):
ROUTING_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/supplychainpulse_test \
  .venv/Scripts/python -m pytest tests/test_db.py
```

The database name must contain `test`; the suite writes to `trade_nodes` and `trade_lanes`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | — | Postgres DSN; omit to run inline-graph only |
| `ROUTING_DB_POOL_MIN` / `_MAX` | 1 / 5 | asyncpg pool bounds |
| `ROUTING_MAX_NODE_SEQUENCES` | 2000 | Yen enumeration budget before optimality is downgraded |
| `ROUTING_MAX_LANE_COMBINATIONS` | 512 | Parallel-lane combinations scored per sequence |
| `ROUTING_VAR_SIMULATIONS` | 50000 | Default Monte Carlo scenario count |
| `ROUTING_VAR_SEED` | 42 | Seed for reproducible risk numbers; unset for fresh randomness |
