"""Trade-route graph construction (spec §3.4, §7.2).

The spec's reference builds an ``nx.DiGraph``, which silently keeps only the last lane between
any node pair. The schema deliberately permits parallel lanes — sea vs. air vs. rail between the
same two facilities are different rows with different cost/transit trade-offs — so this module
holds them in a ``MultiDiGraph`` and additionally derives a *collapsed* simple digraph used only
to enumerate candidate node sequences.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping

import networkx as nx

from .landed_cost import lower_bound_weight
from .models import CostBasis, TradeLane, TradeNode

#: Edge attribute holding the admissible lower-bound cost on the collapsed graph.
LOWER_BOUND = "lb_weight"


class TradeGraph:
    """Nodes and lanes indexed for routing.

    Two views are maintained:

    * ``multi`` — every lane, as a ``MultiDiGraph``; the source of truth for pricing.
    * ``collapsed`` — one edge per connected node pair weighted by the cheapest lower bound
      across parallel lanes; used purely to enumerate node sequences in non-decreasing
      lower-bound order.
    """

    __slots__ = ("nodes", "lanes", "multi", "collapsed", "basis", "_lanes_by_pair")

    def __init__(
        self,
        nodes: Iterable[TradeNode],
        lanes: Iterable[TradeLane],
        basis: CostBasis,
    ) -> None:
        self.nodes: dict[str, TradeNode] = {node.id: node for node in nodes}
        self.basis = basis
        self.lanes: dict[str, TradeLane] = {}
        self._lanes_by_pair: dict[tuple[str, str], list[TradeLane]] = {}

        self.multi = nx.MultiDiGraph()
        for node in self.nodes.values():
            self.multi.add_node(
                node.id,
                name=node.node_name,
                country=node.country_code,
                facility_type=node.facility_type,
                compliance_attributes=node.compliance_attributes,
            )

        for lane in lanes:
            if lane.origin_node_id not in self.nodes or lane.destination_node_id not in self.nodes:
                # A lane whose endpoints were not supplied cannot be priced; skipping keeps a
                # partial node fetch from producing a graph that raises deep inside the search.
                continue
            self.lanes[lane.id] = lane
            self._lanes_by_pair.setdefault((lane.origin_node_id, lane.destination_node_id), []).append(lane)
            self.multi.add_edge(
                lane.origin_node_id,
                lane.destination_node_id,
                key=lane.id,
                lane=lane,
                transit_days=lane.transit_days,
                tariff_rate=lane.tariff_rate,
            )

        self.collapsed = nx.DiGraph()
        self.collapsed.add_nodes_from(self.multi.nodes(data=True))
        for (origin_id, destination_id), parallel in self._lanes_by_pair.items():
            destination = self.nodes[destination_id]
            best = min(lower_bound_weight(lane, destination, basis) for lane in parallel)
            self.collapsed.add_edge(origin_id, destination_id, **{LOWER_BOUND: best})

    def lanes_between(self, origin_id: str, destination_id: str) -> list[TradeLane]:
        """Every parallel lane from `origin_id` to `destination_id`, cheapest lower bound first."""
        parallel = self._lanes_by_pair.get((origin_id, destination_id), [])
        destination = self.nodes[destination_id]
        return sorted(parallel, key=lambda lane: lower_bound_weight(lane, destination, self.basis))

    def sequence_lower_bound(self, node_ids: tuple[str, ...]) -> float:
        """Lower-bound cost of a node sequence, excluding the goods value itself."""
        return sum(
            self.collapsed[origin_id][destination_id][LOWER_BOUND]
            for origin_id, destination_id in zip(node_ids, node_ids[1:])
        )

    def has_node(self, node_id: str) -> bool:
        return node_id in self.nodes

    @property
    def node_map(self) -> Mapping[str, TradeNode]:
        return self.nodes

    def __repr__(self) -> str:  # pragma: no cover - diagnostics only
        return f"TradeGraph(nodes={len(self.nodes)}, lanes={len(self.lanes)})"


def build_trade_graph(
    nodes_data: Iterable[Mapping[str, object]],
    lanes_data: Iterable[Mapping[str, object]],
    basis: CostBasis,
) -> TradeGraph:
    """Build a `TradeGraph` from raw mappings (DB rows or request payloads).

    Mirrors the spec §7.2 entry point, but preserves parallel lanes and validates inputs.
    """
    nodes = [
        TradeNode(
            id=str(row["id"]),
            node_name=str(row["node_name"]),
            country_code=str(row["country_code"]),
            facility_type=row.get("facility_type"),  # type: ignore[arg-type]
            compliance_attributes=tuple(row.get("compliance_attributes") or ()),
        )
        for row in nodes_data
    ]
    lanes = [
        TradeLane(
            id=str(row["id"]),
            origin_node_id=str(row["origin_node_id"]),
            destination_node_id=str(row["destination_node_id"]),
            freight_cost_per_unit=float(row["freight_cost_per_unit"]),
            transit_days=int(row["transit_days"]),
            tariff_rate=float(row["tariff_rate"]),
            processing_cost_per_unit=float(row.get("processing_cost_per_unit") or 0.0),
            hs_code_transformation=bool(row.get("hs_code_transformation") or False),
            mode=(str(row["mode"]) if row.get("mode") else None),
        )
        for row in lanes_data
    ]
    return TradeGraph(nodes, lanes, basis)
