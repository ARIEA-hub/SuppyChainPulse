"""QUBO formulation of route selection (spec §3.5).

Spec §3.5 gives the cost Hamiltonian::

    H_C = sum_ij w_ij x_i x_j + lambda * sum_k Penalty_k(x)

with ``x_i`` a binary lane-selection variable, ``w_ij`` landed cost, and ``lambda`` penalising
regulatory violations such as failing a Buy America / BABA threshold.

What this module does and does not do
-------------------------------------
It **builds** the QUBO — the matrix a QAOA circuit or a quantum annealer consumes — and solves it
classically (exhaustive for small instances, simulated annealing beyond). No quantum backend is
invoked; `solve_qubo` is what makes the formulation testable and what a QAOA result must be
checked against.

For the corridor sizes this service handles, `yen.k_shortest_routes` is both exact and faster, and
it optimises true path-dependent cost, which a QUBO's fixed coefficients cannot express. The QUBO
earns its place when the problem stops being a single shortest path — selecting many shipments
across a shared network under joint capacity and content rules, where the search space is the
``2^N`` the spec describes.
"""

from __future__ import annotations

import math
import random
from collections.abc import Sequence
from dataclasses import dataclass, field

import numpy as np

from .graph import TradeGraph
from .landed_cost import lower_bound_weight
from .models import TradeLane


@dataclass(slots=True)
class QuboProblem:
    """An upper-triangular QUBO.

    Energy of an assignment ``x`` is::

        E(x) = sum_i Q[i,i] x_i + sum_{i<j} Q[i,j] x_i x_j + offset
    """

    matrix: np.ndarray
    offset: float
    #: Lane backing each variable index.
    lanes: tuple[TradeLane, ...]
    #: Penalty weight applied to constraint violations.
    penalty: float

    @property
    def size(self) -> int:
        return len(self.lanes)

    def energy(self, assignment: Sequence[int] | np.ndarray) -> float:
        """Energy of a binary assignment."""
        x = np.asarray(assignment, dtype=float)
        if x.shape != (self.size,):
            raise ValueError(f"assignment must have length {self.size}")
        return float(x @ np.triu(self.matrix, 1) @ x + np.diag(self.matrix) @ x + self.offset)

    def selected_lanes(self, assignment: Sequence[int] | np.ndarray) -> list[TradeLane]:
        return [lane for lane, bit in zip(self.lanes, assignment) if bit]


@dataclass(slots=True)
class QuboSolution:
    assignment: tuple[int, ...]
    energy: float
    lanes: tuple[TradeLane, ...]
    #: True when the selected lanes form a simple origin->destination path.
    is_valid_path: bool
    node_sequence: tuple[str, ...] = ()
    method: str = "exhaustive"
    evaluations: int = 0
    violations: tuple[str, ...] = field(default_factory=tuple)


@dataclass(slots=True)
class IsingModel:
    """The QUBO in Ising form — the shape annealers and QAOA circuits actually consume.

    Energy of a spin configuration ``s`` in ``{-1, +1}^n``::

        E(s) = sum_i h[i] s_i + sum_{i<j} J[i,j] s_i s_j + offset

    Obtained from the QUBO by ``x_i = (1 - s_i) / 2``. The mapping is exact, so
    ``ising.energy(s) == qubo.energy(x)`` for corresponding assignments; `test_qubo_and_traversal`
    asserts that over random assignments.

    On hardware, ``h`` becomes the transverse-field cost term's local biases and ``J`` the coupler
    strengths; the ``offset`` is a constant a quantum backend neither sees nor needs.
    """

    h: np.ndarray
    J: np.ndarray
    offset: float

    @property
    def size(self) -> int:
        return len(self.h)

    def energy(self, spins: Sequence[int] | np.ndarray) -> float:
        s = np.asarray(spins, dtype=float)
        if s.shape != (self.size,):
            raise ValueError(f"spins must have length {self.size}")
        return float(self.h @ s + s @ np.triu(self.J, 1) @ s + self.offset)

    @staticmethod
    def spins_to_bits(spins: Sequence[int] | np.ndarray) -> np.ndarray:
        """``x = (1 - s) / 2`` — spin -1 means the variable is on."""
        return ((1 - np.asarray(spins, dtype=int)) // 2).astype(int)

    @staticmethod
    def bits_to_spins(bits: Sequence[int] | np.ndarray) -> np.ndarray:
        """``s = 1 - 2x``."""
        return (1 - 2 * np.asarray(bits, dtype=int)).astype(int)


def to_ising(problem: QuboProblem) -> IsingModel:
    """Convert the QUBO to its Ising equivalent.

    Substituting ``x_i = (1 - s_i) / 2`` into
    ``E = sum_i Q_ii x_i + sum_{i<j} Q_ij x_i x_j + offset`` and collecting terms gives::

        h_i    = -Q_ii / 2 - (1/4) * sum_{j != i} Q_(ij)
        J_ij   =  Q_ij / 4
        offset = offset + sum_i Q_ii / 2 + sum_{i<j} Q_ij / 4
    """
    size = problem.size
    matrix = np.triu(problem.matrix)
    diagonal = np.diag(matrix).copy()
    couplings = matrix - np.diag(diagonal)
    # Pair coefficient touching i, whether i is the row or the column index.
    pair_totals = couplings.sum(axis=1) + couplings.sum(axis=0)

    return IsingModel(
        h=-diagonal / 2.0 - pair_totals / 4.0,
        J=couplings / 4.0,
        offset=problem.offset + diagonal.sum() / 2.0 + couplings.sum() / 4.0,
        # `couplings` is upper-triangular, so `.sum()` already counts each pair once.
    ) if size else IsingModel(h=np.zeros(0), J=np.zeros((0, 0)), offset=problem.offset)


def hamiltonian_diagonal(problem: QuboProblem, *, max_bits: int = 22) -> np.ndarray:
    """The cost Hamiltonian's diagonal: energy of every basis state, indexed by bitmask.

    ``H_C`` is **diagonal in the computational basis** — it contains no off-diagonal terms, since
    every operator in it commutes. Its eigenvalues therefore *are* these energies, and a dense
    eigendecomposition would return the same numbers at ``O(4^n)`` cost instead of ``O(2^n)``.
    `ground_state_energy` exploits that rather than calling an eigensolver for appearance's sake.

    This vector is the exact reference a QAOA or annealer run is scored against: the optimum is
    ``min(diagonal)`` and the approximation ratio is ``<H_C> / min(diagonal)``.
    """
    if problem.size > max_bits:
        raise ValueError(
            f"a {problem.size}-variable Hamiltonian needs 2^{problem.size} entries; "
            f"raise max_bits deliberately if that is really intended"
        )
    states = 1 << problem.size
    bits = ((np.arange(states)[:, None] >> np.arange(problem.size)) & 1).astype(float)
    upper = np.triu(problem.matrix, 1)
    linear = bits @ np.diag(problem.matrix)
    quadratic = np.einsum("si,ij,sj->s", bits, upper, bits)
    return linear + quadratic + problem.offset


def ground_state_energy(problem: QuboProblem, *, max_bits: int = 22) -> tuple[float, tuple[int, ...]]:
    """Exact ground state via the Hamiltonian diagonal. Returns ``(energy, assignment)``."""
    diagonal = hamiltonian_diagonal(problem, max_bits=max_bits)
    index = int(np.argmin(diagonal))
    return float(diagonal[index]), tuple((index >> bit) & 1 for bit in range(problem.size))


def build_route_qubo(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    *,
    penalty: float | None = None,
    required_node_attributes: frozenset[str] = frozenset(),
    compliance_penalty: float | None = None,
) -> QuboProblem:
    """Encode "cheapest compliant origin->destination path" as a QUBO.

    One binary per lane. Flow conservation is imposed as a quadratic penalty at every node::

        sum_{e out of v} x_e - sum_{e into v} x_e = b_v,   b_v = +1 at origin, -1 at destination, else 0

    Squaring that residual and expanding (using ``x^2 = x`` for binaries) gives the diagonal and
    off-diagonal contributions below.

    Args:
        graph: Source of lanes and their costs.
        origin_node_id: Source node.
        destination_node_id: Sink node.
        penalty: Flow-constraint weight. Defaults to more than the total cost of using every lane,
            which guarantees no infeasible assignment can undercut a feasible one.
        required_node_attributes: Attributes an intermediate node must carry to be used freely.
        compliance_penalty: Extra cost charged to lanes entering a node that lacks those
            attributes. Defaults to `penalty`.
    """
    if not graph.has_node(origin_node_id) or not graph.has_node(destination_node_id):
        raise KeyError("origin and destination must both exist in the graph")

    lanes = tuple(graph.lanes.values())
    size = len(lanes)
    if size == 0:
        return QuboProblem(np.zeros((0, 0)), 0.0, (), penalty or 0.0)

    weights = np.array(
        [lower_bound_weight(lane, graph.nodes[lane.destination_node_id], graph.basis) for lane in lanes]
    )
    # Any penalty exceeding the cost of switching on every lane makes violating a constraint
    # strictly worse than any feasible assignment.
    if penalty is None:
        penalty = float(weights.sum()) + 1.0
    if compliance_penalty is None:
        compliance_penalty = penalty

    matrix = np.zeros((size, size))
    offset = 0.0

    # Objective: linear landed cost per selected lane.
    for index, weight in enumerate(weights):
        matrix[index, index] += weight

    # Compliance: charge lanes that enter a node missing a required attribute.
    if required_node_attributes:
        for index, lane in enumerate(lanes):
            destination = graph.nodes[lane.destination_node_id]
            if destination.id != origin_node_id and not required_node_attributes.issubset(
                destination.compliance_attributes
            ):
                matrix[index, index] += compliance_penalty

    # Flow conservation at every node.
    for node_id in graph.nodes:
        coefficients = np.zeros(size)
        for index, lane in enumerate(lanes):
            if lane.origin_node_id == node_id:
                coefficients[index] += 1.0
            if lane.destination_node_id == node_id:
                coefficients[index] -= 1.0
        if not coefficients.any():
            continue

        target = 1.0 if node_id == origin_node_id else (-1.0 if node_id == destination_node_id else 0.0)
        # (sum_e c_e x_e - b)^2 expanded, with x^2 = x folded into the diagonal.
        for index in range(size):
            if coefficients[index]:
                matrix[index, index] += penalty * (coefficients[index] ** 2 - 2.0 * target * coefficients[index])
        for i in range(size):
            if not coefficients[i]:
                continue
            for j in range(i + 1, size):
                if coefficients[j]:
                    matrix[i, j] += penalty * 2.0 * coefficients[i] * coefficients[j]
        offset += penalty * target**2

    return QuboProblem(matrix=matrix, offset=offset, lanes=lanes, penalty=penalty)


def _decode_path(
    problem: QuboProblem,
    assignment: Sequence[int],
    origin_node_id: str,
    destination_node_id: str,
) -> tuple[bool, tuple[str, ...], tuple[str, ...]]:
    """Check that the selected lanes chain into one simple origin->destination path."""
    selected = problem.selected_lanes(assignment)
    if not selected:
        return False, (), ("no lanes selected",)

    outgoing: dict[str, list[TradeLane]] = {}
    for lane in selected:
        outgoing.setdefault(lane.origin_node_id, []).append(lane)

    violations: list[str] = []
    if any(len(lanes) > 1 for lanes in outgoing.values()):
        violations.append("a node has more than one outgoing lane selected")

    sequence = [origin_node_id]
    current = origin_node_id
    visited = {origin_node_id}
    for _ in range(len(selected)):
        lanes = outgoing.get(current)
        if not lanes:
            break
        current = lanes[0].destination_node_id
        if current in visited:
            violations.append("selected lanes contain a cycle")
            break
        visited.add(current)
        sequence.append(current)

    if current != destination_node_id:
        violations.append("selected lanes do not reach the destination")
    if len(sequence) - 1 != len(selected) and "selected lanes contain a cycle" not in violations:
        violations.append("selected lanes include edges outside the path")

    return not violations, tuple(sequence), tuple(violations)


def solve_qubo(
    problem: QuboProblem,
    origin_node_id: str,
    destination_node_id: str,
    *,
    max_exhaustive_bits: int = 20,
    restarts: int = 24,
    sweeps: int = 2_000,
    seed: int | None = None,
) -> QuboSolution:
    """Minimise the QUBO classically.

    Exhaustive enumeration is used up to `max_exhaustive_bits` variables (exact); beyond that,
    simulated annealing with random restarts (heuristic, so the result is a bound, not a proof).
    """
    if problem.size == 0:
        return QuboSolution((), problem.offset, (), False, method="empty", violations=("graph has no lanes",))

    if problem.size <= max_exhaustive_bits:
        best_assignment, best_energy, evaluations = _solve_exhaustive(problem)
        method = "exhaustive"
    else:
        best_assignment, best_energy, evaluations = _solve_annealing(problem, restarts, sweeps, seed)
        method = "simulated_annealing"

    is_valid, sequence, violations = _decode_path(
        problem, best_assignment, origin_node_id, destination_node_id
    )
    return QuboSolution(
        assignment=tuple(best_assignment),
        energy=best_energy,
        lanes=tuple(problem.selected_lanes(best_assignment)),
        is_valid_path=is_valid,
        node_sequence=sequence,
        method=method,
        evaluations=evaluations,
        violations=violations,
    )


def _solve_exhaustive(problem: QuboProblem) -> tuple[list[int], float, int]:
    size = problem.size
    best_assignment = [0] * size
    best_energy = math.inf
    for mask in range(1 << size):
        assignment = [(mask >> bit) & 1 for bit in range(size)]
        energy = problem.energy(assignment)
        if energy < best_energy:
            best_energy, best_assignment = energy, assignment
    return best_assignment, best_energy, 1 << size


def _solve_annealing(
    problem: QuboProblem, restarts: int, sweeps: int, seed: int | None
) -> tuple[list[int], float, int]:
    rng = random.Random(seed)
    size = problem.size
    best_assignment = [0] * size
    best_energy = math.inf
    evaluations = 0

    for _ in range(restarts):
        assignment = [rng.randint(0, 1) for _ in range(size)]
        energy = problem.energy(assignment)
        evaluations += 1
        for sweep in range(sweeps):
            # Geometric cooling from a temperature that accepts most uphill moves initially.
            temperature = max(1e-9, (1.0 - sweep / sweeps) * abs(problem.penalty) * 0.5)
            bit = rng.randrange(size)
            assignment[bit] ^= 1
            candidate = problem.energy(assignment)
            evaluations += 1
            if candidate <= energy or rng.random() < math.exp((energy - candidate) / temperature):
                energy = candidate
            else:
                assignment[bit] ^= 1  # reject
        if energy < best_energy:
            best_energy, best_assignment = energy, list(assignment)

    return best_assignment, best_energy, evaluations
