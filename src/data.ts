"use strict";

/** Turns the rows Power BI supplies into a graph of nodes and links, and sizes them. */
import powerbi from "powerbi-visuals-api";
import { SimulationLinkDatum, SimulationNodeDatum } from "d3-force";

export interface Node extends SimulationNodeDatum {
    id: string;         // what identifies the node: the Source or Target value itself
    name: string;       // its label on screen: the alias, which may be blank (no label); the id if no alias field is used
    group: string;
    total: number;      // sum of the visible links' values
    degree: number;     // number of visible links
    radius: number;
    visible: boolean;
}

export interface Link extends SimulationLinkDatum<Node> {
    source: Node;
    target: Node;
    type: string;
    amount: number;
    count: number;
    rows: number[];     // the table rows this link was built from, for cross-filtering
    lane: number;       // sideways offset, so several links between the same two nodes do not overlap
    value: number;      // amount or count, whichever the links are being sized by
    width: number;
    visible: boolean;
}

export interface Graph {
    nodes: Node[];
    links: Link[];
    types: string[];
    groups: string[];
    amountName: string | null;   // display names of the two measures, or null if not supplied
    countName: string | null;
    largestFirst: Node[];        // visible nodes, largest first; set by measure()
    visibleLinks: number;        // how many links are visible; set by measure()
}

export type SizeBy = "amount" | "count";

/** The smallest and largest a circle and a line may be drawn. */
export interface Sizes { minRadius: number; maxRadius: number; minWidth: number; maxWidth: number }

/**
 * Build the graph. Returns null until Source and Target have been added.
 * `previous` holds the nodes already on screen, by id, so they keep their positions when the data changes.
 *
 * Two rows refer to the same node only if their Source or Target values are identical. The alias is
 * just a label: two different nodes may share one, and they stay two nodes.
 */
export function readGraph(table: powerbi.DataViewTable, previous: Map<string, Node>): Graph | null {
    const column = (role: string) => table ? table.columns.findIndex(c => c.roles?.[role]) : -1;
    const [s, t, sa, ta, lt, sg, tg, am, ct] =
        ["source", "target", "sourceAlias", "targetAlias", "linkType", "sourceGroup", "targetGroup", "amount", "count"].map(column);
    if (s < 0 || t < 0) {
        return null;
    }
    const text = (value: powerbi.PrimitiveValue) => value == null ? "" : String(value);
    const nodes = new Map<string, Node>();
    // With an alias field in use, a blank alias means "no label for this one". Without one, the id is the label.
    const label = (row: powerbi.DataViewTableRow, aliasColumn: number, id: string) => aliasColumn < 0 ? id : text(row[aliasColumn]).trim();
    const node = (id: string, name: string, group: string) => {
        let n = nodes.get(id);
        if (!n) {
            const old = previous.get(id);
            n = { id, name, group, total: 0, degree: 0, radius: 0, visible: true, x: old?.x, y: old?.y, fx: old?.fx, fy: old?.fy };
            nodes.set(id, n);
        }
        n.name = n.name || name;   // a node that is blank on one row may be named on another
        n.group = n.group || group;
        return n;
    };

    const links = new Map<string, Link>();
    const types = new Set<string>();
    const rows = table.rows;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const from = text(row[s]);
        const to = text(row[t]);
        if (!from || !to || from === to) {
            continue;
        }
        const type = lt < 0 ? "" : text(row[lt]);
        const key = from + "\u0000" + to + "\u0000" + type;
        let link = links.get(key);
        if (!link) {
            link = {
                source: node(from, label(row, sa, from), sg < 0 ? "" : text(row[sg])),
                target: node(to, label(row, ta, to), tg < 0 ? "" : text(row[tg])),
                type, amount: 0, count: 0, rows: [], lane: 0, value: 0, width: 0, visible: true,
            };
            links.set(key, link);
            types.add(type);
        }
        link.amount += am < 0 ? 0 : Number(row[am]) || 0;
        link.count += ct < 0 ? 1 : Number(row[ct]) || 0;
        link.rows.push(i);
    }

    const graph: Graph = {
        nodes: [...nodes.values()], links: [...links.values()],
        types: [...types].sort(), groups: [...new Set([...nodes.values()].map(n => n.group))].sort(),
        amountName: am < 0 ? null : table.columns[am].displayName,
        countName: ct < 0 ? null : table.columns[ct].displayName,
        largestFirst: [], visibleLinks: 0,
    };
    assignLanes(graph.links);
    placeNewNodes(graph);
    return graph;
}

/** Spread the links that join the same two nodes into side-by-side lanes. */
function assignLanes(links: Link[]) {
    const pairs = new Map<string, Link[]>();
    for (const link of links) {
        const [a, b] = [link.source.id, link.target.id];
        const key = a < b ? a + "\u0000" + b : b + "\u0000" + a;
        const pair = pairs.get(key);
        if (pair) {
            pair.push(link);
        } else {
            pairs.set(key, [link]);
        }
    }
    for (const pair of pairs.values()) {
        if (pair.length === 1) {
            continue;
        }
        pair.forEach((link, i) => {
            const lane = i - (pair.length - 1) / 2;
            // a lane is measured to one side of the line from the first id to the second, whichever way the link points
            link.lane = link.source.id < link.target.id ? lane : -lane;
        });
    }
}

/** A node that has just appeared starts next to one it is linked to, so it does not fly in from the centre. */
function placeNewNodes(graph: Graph) {
    let offset = 0;
    for (const link of graph.links) {
        for (const [fresh, placed] of [[link.source, link.target], [link.target, link.source]]) {
            if (fresh.x === undefined && placed.x !== undefined) {
                const angle = (offset++) * 2.4;  // the golden angle spreads them evenly round the neighbour
                fresh.x = placed.x + 30 * Math.cos(angle);
                fresh.y = placed.y + 30 * Math.sin(angle);
            }
        }
    }
}

/** Apply the filters and work out every size. Returns true if the set of visible nodes or links changed. */
export function measure(graph: Graph, sizeBy: SizeBy, hiddenTypes: Set<string>, hiddenGroups: Set<string>, sizes: Sizes): boolean {
    let changed = false;
    for (const n of graph.nodes) {
        n.total = 0;
        n.degree = 0;
    }
    let largestLink = 0;
    graph.visibleLinks = 0;
    for (const link of graph.links) {
        const visible = !hiddenTypes.has(link.type) && !hiddenGroups.has(link.source.group) && !hiddenGroups.has(link.target.group);
        changed = changed || visible !== link.visible;
        link.visible = visible;
        link.value = sizeBy === "amount" ? link.amount : link.count;
        if (visible) {
            link.source.total += link.value;
            link.target.total += link.value;
            link.source.degree++;
            link.target.degree++;
            graph.visibleLinks++;
            largestLink = Math.max(largestLink, link.value);
        }
    }
    let largestNode = 0;
    for (const n of graph.nodes) {
        const visible = n.degree > 0;
        changed = changed || visible !== n.visible;
        n.visible = visible;
        largestNode = Math.max(largestNode, n.total);
    }
    // area, not radius or width, follows the value, so something twice the size looks twice as big
    for (const n of graph.nodes) {
        n.radius = sizes.minRadius + (largestNode ? (sizes.maxRadius - sizes.minRadius) * Math.sqrt(n.total / largestNode) : 0);
    }
    for (const link of graph.links) {
        link.width = sizes.minWidth + (largestLink ? (sizes.maxWidth - sizes.minWidth) * Math.sqrt(link.value / largestLink) : 0);
    }
    graph.largestFirst = graph.nodes.filter(n => n.visible).sort((a, b) => b.radius - a.radius);
    return changed;
}
