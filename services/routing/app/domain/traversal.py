"""Graph traversal analyses (spec §3.4 "Graph Traversal Selection Rules").

The spec assigns each traversal a distinct job:

* **BFS** — minimal hop counts, to restrict lead-time variance. Fewer handoffs means fewer
  independent delay distributions compounding.
* **DFS** — walk long-chain compliance rules to surface regulatory bottlenecks.

Bottleneck detection is the operationally valuable half: a node every viable route depends on is
a single point of failure, whether from a tariff change, a port closure or a sanctions listing.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Iterator

import networkx as nx

from .graph import TradeGraph
from .models import RouteConstraints, TradeNode


def min_hop_paths(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    *,
    limit: int = 10,
) -> list[tuple[str, ...]]:
    """Every node sequence achieving the minimum hop count, breadth-first.

    Distinct from the cost search: this answers "what is the structurally shortest chain",
    which bounds lead-time variance regardless of price.
    """
    if not graph.has_node(origin_node_id) or not graph.has_node(destination_node_id):
        return []

    frontier: deque[tuple[str, ...]] = deque([(origin_node_id,)])
    found: list[tuple[str, ...]] = []
    best_depth: int | None = None

    while frontier:
        path = frontier.popleft()
        depth = len(path) - 1
        if best_depth is not None and depth > best_depth:
            break  # BFS is depth-ordered, so everything remaining is longer
        node_id = path[-1]
        if node_id == destination_node_id:
            best_depth = depth
            found.append(path)
            if len(found) >= limit:
                break
            continue
        for successor in graph.collapsed.successors(node_id):
            if successor not in path:  # keep paths simple
                frontier.append((*path, successor))

    return found


def compliance_chains(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    required_attributes: frozenset[str],
    *,
    max_depth: int = 8,
    limit: int = 25,
) -> list[tuple[str, ...]]:
    """Depth-first walk returning only chains whose every downstream node carries all
    `required_attributes` (e.g. ``BABA_Compliant``, ``USMCA_Eligible``).

    Depth-first is the right shape here: a chain is abandoned the moment a node fails the rule,
    so non-compliant subtrees are never expanded.
    """
    if not graph.has_node(origin_node_id) or not graph.has_node(destination_node_id):
        return []

    chains: list[tuple[str, ...]] = []

    def walk(path: tuple[str, ...]) -> None:
        if len(chains) >= limit or len(path) - 1 >= max_depth:
            return
        current = path[-1]
        for successor in graph.collapsed.successors(current):
            if successor in path:
                continue
            node = graph.nodes[successor]
            if not required_attributes.issubset(node.compliance_attributes):
                continue
            extended = (*path, successor)
            if successor == destination_node_id:
                chains.append(extended)
                if len(chains) >= limit:
                    return
                continue
            walk(extended)

    walk((origin_node_id,))
    return chains


def find_bottlenecks(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
) -> list[TradeNode]:
    """Intermediate nodes whose removal disconnects origin from destination.

    These are the regulatory/physical single points of failure: every viable route depends on
    them, so a tariff change, port closure or sanctions listing there severs the corridor.
    """
    if not graph.has_node(origin_node_id) or not graph.has_node(destination_node_id):
        return []
    if not nx.has_path(graph.collapsed, origin_node_id, destination_node_id):
        return []

    bottlenecks: list[TradeNode] = []
    for node_id in graph.collapsed.nodes:
        if node_id in (origin_node_id, destination_node_id):
            continue
        pruned = graph.collapsed.copy()
        pruned.remove_node(node_id)
        if not nx.has_path(pruned, origin_node_id, destination_node_id):
            bottlenecks.append(graph.nodes[node_id])
    return bottlenecks


def reachable_nodes(graph: TradeGraph, origin_node_id: str, constraints: RouteConstraints) -> set[str]:
    """Nodes reachable from `origin_node_id` without entering an excluded node."""
    if not graph.has_node(origin_node_id):
        return set()
    seen: set[str] = {origin_node_id}
    frontier = deque([origin_node_id])
    while frontier:
        current = frontier.popleft()
        for successor in graph.collapsed.successors(current):
            if successor in seen or successor in constraints.excluded_node_ids:
                continue
            seen.add(successor)
            frontier.append(successor)
    return seen


def iter_simple_paths(
    graph: TradeGraph,
    origin_node_id: str,
    destination_node_id: str,
    *,
    max_depth: int = 6,
) -> Iterator[tuple[str, ...]]:
    """All simple node sequences up to `max_depth` hops. Used by the QUBO builder."""
    if not graph.has_node(origin_node_id) or not graph.has_node(destination_node_id):
        return
    for path in nx.all_simple_paths(
        graph.collapsed, origin_node_id, destination_node_id, cutoff=max_depth
    ):
        yield tuple(path)
