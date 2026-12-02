"use strict";

/**
 * Network explorer: a full-page, interactive network of typed links between names.
 *
 * Fields: Source and Target (text) identify the two ends of each link. Optional: Source alias and Target alias
 * (the names shown on screen in their place), Link type (colours the links and lets them be filtered),
 * Source group and Target group (colour the circles), Amount and Count (numbers that size everything).
 *
 * This file wires the parts together: data.ts builds the graph, renderer.ts draws it, and the code
 * here runs the layout, the mouse, the filter panel on the left and the detail panel on the right.
 */
import powerbi from "powerbi-visuals-api";
import { FormattingSettingsService } from "powerbi-visuals-utils-formattingmodel";
import {
    forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, ForceLink, ForceManyBody, ForceX, ForceY, Simulation,
} from "d3-force";
import { quadtree, Quadtree } from "d3-quadtree";
import { select, Selection } from "d3-selection";
import { zoom, zoomIdentity, D3ZoomEvent, ZoomBehavior } from "d3-zoom";
import "./../style/visual.less";

import { Graph, Link, Node, SizeBy, measure, readGraph } from "./data";
import { Renderer, linkGeometry } from "./renderer";
import { ExplorerSettings, LINK_COLOURS, within } from "./settings";

import IVisual = powerbi.extensibility.visual.IVisual;
import IVisualHost = powerbi.extensibility.visual.IVisualHost;
import VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
import VisualTooltipDataItem = powerbi.extensibility.VisualTooltipDataItem;

type Div = Selection<HTMLDivElement, unknown, null, undefined>;

const COLLIDE_UP_TO = 2000;     // beyond this many circles, the layout stops checking for overlaps to stay fast
const FRAME_BUDGET = 12;        // milliseconds of layout work allowed per frame, so the page stays responsive
// How lively the layout is kept while a circle is dragged. The usual value is 0.3; at that, on a graph
// of loosely joined clusters, everything drifts. At 0.1 the neighbours still follow and the rest stays put.
const DRAG_HEAT = 0.1;
const SETTLE_AFTER = 150;       // milliseconds without movement before a large graph is redrawn in full

/** Distance from point p to the segment a-b. */
function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
    const dx = bx - ax, dy = by - ay;
    const along = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    return Math.hypot(px - ax - along * dx, py - ay - along * dy);
}

export class Visual implements IVisual {
    private host: IVisualHost;
    private selectionManager: powerbi.extensibility.ISelectionManager;
    private settings: ExplorerSettings;
    private settingsService = new FormattingSettingsService();

    // page elements
    private root: Div;
    private filters: Div;
    private search: Selection<HTMLInputElement, unknown, null, undefined>;
    private sizeSection: Div;
    private sizeChoice: Selection<HTMLSelectElement, unknown, null, undefined>;
    private summary: Div;
    private pickerButton: Selection<HTMLButtonElement, unknown, null, undefined>;
    private pickerMenu: Div;
    private typeList: Div;
    private groupList: Div;
    private stage: Div;
    private canvas: Selection<HTMLCanvasElement, unknown, null, undefined>;
    private message: Div;
    private detail: Div;

    // data and what the user has chosen
    private table: powerbi.DataViewTable;
    private graph: Graph | null = null;
    private known = new Map<string, Node>();    // every node seen so far, so positions survive a change of data
    private sizeBy: SizeBy = "count";
    private hideOthers = false;                 // hide every link whose type has not been given a colour
    private hiddenGroups = new Set<string>();
    private colouredTypes: (string | null)[] = LINK_COLOURS.map(() => null);  // which link type has each colour
    private savedColours = "";                  // the same, as last saved with or read from the report
    private selected: Node | null = null;
    private neighbours: Set<Node> | null = null;
    private matches: Set<Node> | null = null;
    private hovered: Node | null = null;
    private hoveredLink: Link | null = null;

    // drawing, layout and mouse
    private renderer: Renderer;
    private simulation: Simulation<Node, Link>;
    private zoomer: ZoomBehavior<HTMLCanvasElement, unknown>;
    private tree: Quadtree<Node> | null = null;  // for finding the circle under the mouse; rebuilt after the layout moves
    private userMoved = false;                   // until the user pans or zooms, the view keeps itself fitted to the graph
    private frame = 0;
    private layoutFrame = 0;
    private moving = false;                      // the view changed in the last moment; see Renderer.draw
    private settle = 0;
    private dragging: Node | null = null;
    private dragged = false;
    private unhurried = false;                   // a drag is under way or settling; see runLayout
    private lastMove: MouseEvent | null = null;
    private colours = new Map<string, string>();
    private layoutSettings = "";                 // the layout options last applied, to notice when one is changed

    constructor(options: VisualConstructorOptions) {
        this.host = options.host;
        this.selectionManager = this.host.createSelectionManager();
        this.root = select(options.element).append("div").classed("network-explorer", true);
        this.buildPage();
        this.renderer = new Renderer(this.canvas.node());

        this.simulation = forceSimulation<Node, Link>()
            .force("link", forceLink<Node, Link>())
            .force("repel", forceManyBody<Node>())
            .force("x", forceX<Node>())   // these two pull everything gently towards the middle
            .force("y", forceY<Node>())
            .stop();  // the layout is stepped by runLayout(), not by d3's own timer; refresh() sets the strengths

        this.zoomer = zoom<HTMLCanvasElement, unknown>()
            .scaleExtent([0.02, 12])
            // a press on a circle drags that circle; anywhere else it pans the view
            .filter((event: MouseEvent) => !event.button && (event.type === "wheel" || !this.nodeAt(event)))
            .on("zoom", (event: D3ZoomEvent<HTMLCanvasElement, unknown>) => {
                this.userMoved = this.userMoved || !!event.sourceEvent;
                this.renderer.x = event.transform.x;
                this.renderer.y = event.transform.y;
                this.renderer.k = event.transform.k;
                this.requestDraw(true);
            });
        this.canvas.call(this.zoomer).on("dblclick.zoom", null);
        this.listenToMouse();
    }

    // ------------------------------------------------------------------ Power BI entry points
    public update(options: VisualUpdateOptions) {
        this.host.eventService.renderingStarted(options);
        try {
            const dataView = options.dataViews?.[0];
            this.settings = this.settingsService.populateFormattingSettingsModel(ExplorerSettings, dataView);
            if (dataView?.metadata?.segment && this.host.fetchMoreData(true)) {
                return;  // Power BI sends large tables in parts; wait for the rest before drawing
            }
            const saved = String(dataView?.metadata?.objects?.state?.colouredLinks ?? "");
            if (saved && saved !== this.savedColours) {
                this.savedColours = saved;
                this.colouredTypes = LINK_COLOURS.map((_, i) => JSON.parse(saved)[i] ?? null);
            }
            this.table = dataView?.table;
            const firstTime = this.known.size === 0;
            const graph = this.table ? readGraph(this.table, this.known) : null;
            const hasNewNodes = !!graph && graph.nodes.some(n => !this.known.has(n.id));
            if (graph) {
                graph.nodes.forEach(n => this.known.set(n.id, n));
                if (!graph.amountName) {
                    this.sizeBy = "count";
                } else if (!graph.countName) {
                    this.sizeBy = "amount";
                }
            }
            this.graph = graph;
            this.selected = (graph && this.selected && graph.nodes.find(n => n.id === this.selected.id)) || null;
            this.hovered = this.hoveredLink = null;
            this.setMatches();

            this.root.style("width", `${options.viewport.width}px`).style("height", `${options.viewport.height}px`)
                .style("color", this.textColour());
            this.filters.style("display", this.settings.panel.show.value ? null : "none");
            const panel = this.settings.panel.show.value ? within(this.settings.panel.width, 160, 500) : 0;
            this.filters.style("flex-basis", `${panel}px`);
            this.root.style("font-size", `${within(this.settings.panel.fontSize, 8, 24)}px`);
            this.renderer.resize(Math.max(options.viewport.width - panel, 1), options.viewport.height);

            // a first layout starts from scratch; new names nudge it; new numbers only let circles shuffle clear
            // of one another; a resize leaves it alone
            const resizeOnly = options.type === powerbi.VisualUpdateType.Resize || options.type === powerbi.VisualUpdateType.ResizeEnd;
            const layoutSettings = JSON.stringify([this.settings.layout.slices, this.settings.circles.slices].flat()
                .filter(slice => slice.name !== "keepDragged").map(slice => slice.value));  // the drag option does not affect the layout
            const layoutChanged = layoutSettings !== this.layoutSettings;   // an option in the Format pane was changed
            this.layoutSettings = layoutSettings;
            this.refresh(firstTime ? 1 : layoutChanged ? 0.5 : hasNewNodes ? 0.3 : resizeOnly ? 0 : 0.1);
            this.host.eventService.renderingFinished(options);
        } catch (error) {
            this.host.eventService.renderingFailed(options, String(error));
        }
    }

    public getFormattingModel(): powerbi.visuals.FormattingModel {
        return this.settingsService.buildFormattingModel(this.settings);
    }

    public destroy() {
        this.stopLayout();
        cancelAnimationFrame(this.frame);
        clearTimeout(this.settle);
    }

    // ------------------------------------------------------------------ page layout
    private buildPage() {
        this.filters = this.root.append("div").classed("filters", true);
        const section = (title: string) => {
            const box = this.filters.append("div").classed("section", true);
            box.append("h4").text(title);
            return box;
        };

        const find = section("Find");
        this.search = find.append("input").attr("type", "search").attr("placeholder", "Name or ID, then Enter to go to it");
        this.search
            .on("input", () => { this.setMatches(); this.requestDraw(); })
            .on("keydown", (event: KeyboardEvent) => {
                if (event.key === "Enter" && this.matches?.size) {
                    this.goTo(this.graph.largestFirst.find(n => this.matches.has(n)));
                }
            });
        const buttons = find.append("div").classed("buttons", true);
        buttons.append("button").text("Fit view").attr("title", "Zoom out to show everything")
            .on("click", () => { this.userMoved = false; this.fit(); });
        buttons.append("button").text("Reset").attr("title", "Show everything again and let moved nodes go")
            .on("click", () => {
                this.hideOthers = false;
                this.hiddenGroups.clear();
                this.graph?.nodes.forEach(n => { n.fx = n.fy = null; });
                this.search.property("value", "");
                this.setMatches();
                this.pick(null);
                this.refresh(0.3);
            });

        this.sizeSection = section("Size by");
        this.sizeChoice = this.sizeSection.append("select");
        this.sizeChoice.on("change", () => {
            this.sizeBy = this.sizeChoice.property("value");
            this.refresh(0.15);  // the circles change size, so let them shuffle clear of one another
        });

        const links = section("Links");
        const picker = links.append("div").classed("picker", true);
        this.pickerButton = picker.append("button").on("click", () => this.pickerMenu.classed("open", !this.pickerMenu.classed("open")));
        this.pickerMenu = picker.append("div").classed("menu", true);
        select(document).on("click.picker", (event: MouseEvent) => {   // a click anywhere else closes the list
            if (!picker.node().contains(event.target as HTMLElement)) {
                this.pickerMenu.classed("open", false);
            }
        });
        this.typeList = links.append("div");
        this.groupList = section("Node groups").append("div");

        this.stage = this.root.append("div").classed("stage", true);
        this.canvas = this.stage.append("canvas");
        this.message = this.stage.append("div").classed("message", true);
        this.summary = this.stage.append("div").classed("count", true);   // how much is showing, in the bottom left corner
        this.detail = this.stage.append("div").classed("detail", true).style("display", "none");
    }

    /** Redraw the panel: the link type drop-down, the key of coloured link types, and the groups. */
    private drawFilters() {
        const graph = this.graph;
        const both = !!graph?.amountName && !!graph?.countName;
        this.sizeSection.style("display", both ? null : "none");
        this.sizeChoice.selectAll("option").remove();
        if (both) {
            this.sizeChoice.append("option").attr("value", "amount").text(graph.amountName);
            this.sizeChoice.append("option").attr("value", "count").text(graph.countName);
            this.sizeChoice.property("value", this.sizeBy);
        }
        const linksOfType = new Map<string, number>(), nodesInGroup = new Map<string, number>();
        graph?.links.forEach(l => linksOfType.set(l.type, (linksOfType.get(l.type) ?? 0) + 1));
        graph?.nodes.forEach(n => nodesInGroup.set(n.group, (nodesInGroup.get(n.group) ?? 0) + 1));

        // the drop-down lists every link type, most common first; the ones picked there get a colour
        const types = [...(graph?.types ?? [])].sort((x, y) => linksOfType.get(y) - linksOfType.get(x));
        const picked = types.filter(t => this.linkColour(t));
        const full = this.colouredTypes.every(t => t !== null);
        this.pickerButton.text(`${picked.length ? `${picked.length} coloured` : "Choose link types"} ▾`);
        this.pickerMenu.style("background", this.host.colorPalette.background?.value || "#FFFFFF").selectAll("*").remove();
        const options = this.pickerMenu.selectAll<HTMLDivElement, string>("div").data(types).join("div")
            .attr("class", d => `entry option${this.linkColour(d) ? " on" : full ? " unavailable" : ""}`)
            .attr("title", d => this.linkColour(d) ? "Click to remove its colour" : full ? "All the colours are in use" : "Click to colour")
            .on("click", (event: MouseEvent, d: string) => {
                event.stopPropagation();  // the list stays open, so several can be picked in a row
                this.toggleColour(d);
            });
        options.append("span").classed("check", true).text(d => this.linkColour(d) ? "✓" : "");
        options.append("span").classed("name", true).text(d => d || "(blank)");
        options.append("span").classed("number", true).text(d => linksOfType.get(d).toLocaleString());

        // the list under it is the key: one row per coloured type, then the grey remainder
        this.typeList.selectAll("*").remove();
        const rows = this.typeList.selectAll<HTMLDivElement, string>("div").data(picked).join("div").classed("entry", true);
        rows.append("i").classed("line", true).style("background", d => this.linkColour(d));
        rows.append("span").classed("name", true).text(d => d || "(blank)").attr("title", d => d || "(blank)");
        rows.append("span").classed("number", true).text(d => linksOfType.get(d).toLocaleString());
        rows.append("button").classed("remove", true).text("×").attr("title", "Remove its colour")
            .on("click", (_event: MouseEvent, d: string) => this.toggleColour(d));
        const others = types.length - picked.length;
        if (others) {
            const rest = this.typeList.append("div").attr("class", `entry${this.hideOthers ? " off" : ""}`);
            rest.append("i").classed("line plain", true);
            rest.append("span").classed("name", true).text(picked.length ? "All other links" : "All links");
            rest.append("span").classed("number", true)
                .text(types.filter(t => !this.linkColour(t)).reduce((sum, t) => sum + linksOfType.get(t), 0).toLocaleString());
            if (picked.length) {
                rest.append("button").classed("remove", true).text(this.hideOthers ? "show" : "hide")
                    .attr("title", "Show or hide the links that have no colour")
                    .on("click", () => { this.hideOthers = !this.hideOthers; this.refresh(0.3); });
            }
        }

        // groups: tick to show, with the colour of their circles
        this.groupList.selectAll("*").remove();
        const groupRows = this.groupList.selectAll<HTMLDivElement, string>("div").data(graph?.groups ?? []).join("div")
            .attr("class", d => `entry${this.hiddenGroups.has(d) ? " off" : ""}`);
        groupRows.append("input").attr("type", "checkbox").property("checked", d => !this.hiddenGroups.has(d)).attr("title", "Show or hide")
            .on("change", (_event: Event, d: string) => {
                if (!this.hiddenGroups.delete(d)) {
                    this.hiddenGroups.add(d);
                }
                this.refresh(0.3);
            });
        groupRows.append("i").classed("dot", true).style("background", d => this.colour("dot", d));
        groupRows.append("span").classed("name", true).text(d => d || "(blank)").attr("title", d => d || "(blank)");
        groupRows.append("span").classed("number", true).text(d => nodesInGroup.get(d).toLocaleString());

        const count = (shown: number, all: number, word: string) =>
            `${shown === all ? "" : `${shown.toLocaleString()} of `}${all.toLocaleString()} ${word}${all === 1 ? "" : "s"}`;
        this.summary.text(graph ? `${count(graph.largestFirst.length, graph.nodes.length, "node")}  ·  ${count(graph.visibleLinks, graph.links.length, "link")}` : "");
    }

    /** The colour a link type has been given, or null if it is one of the grey ones. */
    private linkColour(type: string): string | null {
        const slot = this.colouredTypes.indexOf(type);
        return slot < 0 ? null : this.settings.linkColours.colours[slot].value.value || LINK_COLOURS[slot];
    }

    /** Give a link type a colour of its own, or take it away. The choice is saved with the report. */
    private toggleColour(type: string) {
        const slot = this.colouredTypes.indexOf(type);
        if (slot >= 0) {
            this.colouredTypes[slot] = null;
        } else {
            const free = this.colouredTypes.indexOf(null);
            if (free < 0) {
                return;  // every colour is in use
            }
            this.colouredTypes[free] = type;
        }
        this.savedColours = JSON.stringify(this.colouredTypes);
        this.host.persistProperties({ merge: [{ objectName: "state", selector: null, properties: { colouredLinks: this.savedColours } }] });
        if (this.colouredTypes.every(t => t === null)) {
            this.hideOthers = false;  // with nothing coloured there is no "other" to hide
        }
        this.refresh(this.hideOthers ? 0.3 : 0);
    }

    /** Show the detail panel for the selected node: its links by type, and who it is most linked to. */
    private drawDetail() {
        const node = this.selected;
        this.detail.style("display", node ? null : "none").selectAll("*").remove();
        if (!node) {
            return;
        }
        this.detail.style("background", this.host.colorPalette.background?.value || "#FFFFFF");
        const short = new Intl.NumberFormat(this.host.locale, { notation: "compact", maximumFractionDigits: 1 });
        const title = this.detail.append("div").classed("title", true);
        title.append("span").text(node.name || node.id).attr("title", node.name || node.id);
        title.append("button").text("×").attr("title", "Close").on("click", () => this.pick(null));

        const byType = new Map<string, { out: number; in: number }>();
        const byPartner = new Map<Node, number>();
        for (const link of this.graph.links) {
            if (!link.visible || (link.source !== node && link.target !== node)) {
                continue;
            }
            const totals = byType.get(link.type) ?? { out: 0, in: 0 };
            totals[link.source === node ? "out" : "in"] += link.value;
            byType.set(link.type, totals);
            const partner = link.source === node ? link.target : link.source;
            byPartner.set(partner, (byPartner.get(partner) ?? 0) + link.value);
        }
        const measureName = this.sizeBy === "amount" ? this.graph.amountName : this.graph.countName ?? "Links";
        // a long id with no name is cut in the middle, where it matters least; the whole of it is in the hover text
        const brief = (n: Node) => n.name || (n.id.length > 22 ? `${n.id.slice(0, 10)}…${n.id.slice(-8)}` : n.id);

        if (node.name && node.name !== node.id) {
            this.detail.append("div").classed("id", true).text(node.id).attr("title", "Select to copy");
        }
        const group = this.detail.append("div").classed("chip", true);
        group.append("i").style("background", this.colour("dot", node.group));
        group.append("span").text(node.group || "No group");

        const stats = this.detail.append("div").classed("stats", true);
        const stat = (value: string, label: string) => {
            const box = stats.append("div");
            box.append("b").text(value);
            box.append("span").text(label);
        };
        stat(node.degree.toLocaleString(), node.degree === 1 ? "link" : "links");
        stat(byPartner.size.toLocaleString(), byPartner.size === 1 ? "other node" : "other nodes");
        stat(short.format(node.total), measureName);

        // one row per link type: what went out from this circle and what came in to it
        this.detail.append("h4").text(`${measureName} by link type`);
        const types = this.detail.append("div").classed("rows three", true);
        ["", "Out", "In"].forEach(h => types.append("span").classed("head", true).text(h));
        for (const [type, totals] of [...byType].sort((x, y) => y[1].out + y[1].in - x[1].out - x[1].in)) {
            const label = types.append("span").classed("label", true).attr("title", type || "(blank)");
            label.append("i").attr("class", `line${this.linkColour(type) ? "" : " plain"}`).style("background", this.linkColour(type));
            label.append("span").text(type || "(blank)");
            types.append("span").classed("number", true).text(totals.out ? short.format(totals.out) : "–");
            types.append("span").classed("number", true).text(totals.in ? short.format(totals.in) : "–");
        }

        this.detail.append("h4").text("Most linked to");
        const partners = this.detail.append("div").classed("rows two", true);
        for (const [partner, value] of [...byPartner].sort((x, y) => y[1] - x[1]).slice(0, 12)) {
            const row = partners.append("div").classed("pick", true)
                .attr("title", `${partner.name ? `${partner.name}\n` : ""}${partner.id}\nClick to go to it`)
                .on("click", () => this.goTo(partner));
            const label = row.append("span").classed("label", true);
            label.append("i").classed("dot", true).style("background", this.colour("dot", partner.group));
            label.append("span").text(brief(partner));
            row.append("span").classed("number", true).text(short.format(value));
        }
        if (byPartner.size > 12) {
            this.detail.append("div").classed("hint", true).text(`and ${(byPartner.size - 12).toLocaleString()} more`);
        }
    }

    // ------------------------------------------------------------------ state changes
    /** Apply the filters and sizes, hand the visible graph to the layout, and redraw everything. */
    private refresh(alpha: number) {
        const graph = this.graph;
        this.tree = null;
        if (graph) {
            const hiddenTypes = new Set(this.hideOthers ? graph.types.filter(t => !this.linkColour(t)) : []);
            const { circles, links, layout } = this.settings;
            const minRadius = within(circles.minSize, 1, 100), minWidth = within(links.minWidth, 0.25, 30);
            measure(graph, this.sizeBy, hiddenTypes, this.hiddenGroups, {
                minRadius, maxRadius: Math.max(minRadius, within(circles.maxSize, 1, 200)),
                minWidth, maxWidth: Math.max(minWidth, within(links.maxWidth, 0.25, 60)),
            });
            const linkDistance = within(layout.linkDistance, 0, 1000), gravity = within(layout.gravity, 0, 100) / 100;
            (this.simulation.force("link") as ForceLink<Node, Link>).distance(l => l.source.radius + l.target.radius + linkDistance);
            // circles stop pushing each other beyond the reach, so loosely linked clusters do not drift far apart
            (this.simulation.force("repel") as ForceManyBody<Node>)
                .strength(-within(layout.repulsion, 0, 5000)).distanceMax(within(layout.reach, 10, 100000));
            (this.simulation.force("x") as ForceX<Node>).strength(gravity);
            (this.simulation.force("y") as ForceY<Node>).strength(gravity);
            const spacing = within(circles.spacing, 0, 200);
            if (this.selected && !this.selected.visible) {
                this.pick(null);
            }
            this.setNeighbours();
            const nodes = graph.largestFirst;
            this.simulation.nodes(nodes);
            // the layout gets one link per pair of names, however many links join them, so no pair is pulled together harder
            const pairs = new Set<string>();
            (this.simulation.force("link") as ForceLink<Node, Link>).links(graph.links.filter(l => {
                const key = l.source.id < l.target.id ? l.source.id + "\u0000" + l.target.id : l.target.id + "\u0000" + l.source.id;
                return l.visible && !pairs.has(key) && !!pairs.add(key);
            }));
            // a larger graph gets a coarser, shorter layout: fewer steps, rougher repulsion, no overlap check
            // A small graph can afford a long run, and needs one: stopped early it is not yet at rest, and
            // dragging a circle would then set the whole graph drifting again.
            const steps = nodes.length > 10000 ? 60 : nodes.length > COLLIDE_UP_TO ? 120 : nodes.length > 1000 ? 300 : 900;
            this.simulation.alphaDecay(1 - Math.pow(0.001, 1 / steps));
            (this.simulation.force("repel") as ForceManyBody<Node>)
                .theta(nodes.length > 10000 ? 2.2 : nodes.length > COLLIDE_UP_TO ? 1.5 : 1);
            this.simulation.force("collide", nodes.length > COLLIDE_UP_TO ? null
                : forceCollide<Node>(n => n.radius + spacing).iterations(2));
        } else {
            this.simulation.nodes([]);
            this.selected = this.neighbours = null;
        }
        this.message.text(!graph ? "Add Source and Target fields" : !graph.links.length ? "No links to show"
            : !graph.largestFirst.length ? "Everything is filtered out" : "");
        this.drawFilters();
        this.drawDetail();
        if (graph && alpha > 0) {
            this.simulation.alpha(alpha);
            this.unhurried = false;
            this.runLayout();
        } else {
            this.stopLayout();
            if (!this.userMoved) {
                this.fit();
            }
            this.requestDraw();
        }
    }

    /**
     * Step the layout until it settles. Each frame does as many steps as fit in the time budget, so a
     * small graph settles almost at once and a large one never freezes the page.
     */
    private runLayout() {
        if (this.layoutFrame) {
            return;
        }
        const step = () => {
            const started = performance.now();
            const running = () => this.simulation.alpha() >= this.simulation.alphaMin();
            // While a circle is being dragged, and while the graph settles afterwards, the layout takes one
            // step per frame, as is usual, so that it moves at a natural speed. A fresh layout takes as many
            // as fit, to get there quickly.
            do {
                this.simulation.tick();
            } while (!this.unhurried && running() && performance.now() - started < FRAME_BUDGET);
            this.tree = null;
            if (this.userMoved) {
                this.requestDraw(true);
            } else {
                this.fit();
            }
            this.layoutFrame = running() ? requestAnimationFrame(step) : 0;
            this.unhurried = this.unhurried && !!this.layoutFrame;
        };
        this.layoutFrame = requestAnimationFrame(step);
    }

    private stopLayout() {
        cancelAnimationFrame(this.layoutFrame);
        this.layoutFrame = 0;
    }

    /** Select a node (or none): highlight it and its links, open the detail panel, and filter the other visuals. */
    private pick(node: Node | null) {
        this.selected = node;
        this.setNeighbours();
        this.drawDetail();
        this.requestDraw();
        if (!node) {
            this.selectionManager.clear();
            return;
        }
        const rows = this.graph.links.filter(l => l.source === node || l.target === node).flatMap(l => l.rows);
        this.selectionManager.select(rows.map(row => this.host.createSelectionIdBuilder().withTable(this.table, row).createSelectionId()));
    }

    /** Select a node and bring it to the middle of the view. */
    private goTo(node: Node) {
        this.userMoved = true;
        const k = Math.max(this.renderer.k, 1);
        this.canvas.call(this.zoomer.transform, zoomIdentity
            .translate(this.renderer.width / 2 - node.x * k, this.renderer.height / 2 - node.y * k).scale(k));
        this.pick(node);
    }

    private setNeighbours() {
        const node = this.selected;
        this.neighbours = node ? new Set([node]) : null;
        if (node) {
            for (const link of this.graph.links) {
                if (link.visible && (link.source === node || link.target === node)) {
                    this.neighbours.add(link.source).add(link.target);
                }
            }
        }
    }

    private setMatches() {
        const query = String(this.search.property("value") ?? "").trim().toLowerCase();
        this.matches = query && this.graph ? new Set(this.graph.nodes.filter(n => n.name.toLowerCase().includes(query) || n.id.toLowerCase().includes(query))) : null;
    }

    // ------------------------------------------------------------------ drawing
    /** Draw on the next frame. `moving` marks a pan, zoom or layout step; see Renderer.draw. */
    private requestDraw(moving = false) {
        if (moving) {
            this.moving = true;
            clearTimeout(this.settle);
            this.settle = window.setTimeout(() => {
                this.moving = false;
                this.requestDraw();
            }, SETTLE_AFTER);
        }
        if (!this.frame) {
            this.frame = requestAnimationFrame(() => {
                this.frame = 0;
                this.draw();
            });
        }
    }

    private draw() {
        const labels = this.settings.labels;
        this.renderer.draw(this.graph, {
            groupColour: group => this.colour("dot", group),
            typeColour: type => this.linkColour(type),
            otherColour: this.settings.links.otherColor.value.value || this.textColour(),
            otherOpacity: within(this.settings.links.otherOpacity, 0, 100) / 100,
            colouredOpacity: within(this.settings.links.colouredOpacity, 0, 100) / 100,
            arrows: this.settings.links.arrows.value,
            textColour: this.textColour(),
            showLabels: labels.show.value,
            fontSize: labels.fontSize.value,
            maxLabels: labels.maxShown.value,
            selected: this.selected, neighbours: this.neighbours, matches: this.matches,
            hovered: this.hovered, hoveredLink: this.hoveredLink,
        }, this.moving);
    }

    /** Zoom and pan so the whole visible graph fits in the view. */
    private fit() {
        const nodes = this.graph?.largestFirst ?? [];
        if (!nodes.length) {
            this.requestDraw();
            return;
        }
        let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (const n of nodes) {
            left = Math.min(left, n.x - n.radius);
            right = Math.max(right, n.x + n.radius);
            top = Math.min(top, n.y - n.radius);
            bottom = Math.max(bottom, n.y + n.radius);
        }
        const { width, height } = this.renderer;
        const k = Math.max(0.02, Math.min(2.5, (width - 80) / (right - left || 1), (height - 70) / (bottom - top || 1)));
        this.canvas.call(this.zoomer.transform, zoomIdentity
            .translate(width / 2 - (left + right) / 2 * k, height / 2 - (top + bottom) / 2 * k).scale(k));
    }

    /** A stable colour from the report theme, used for the groups. */
    private colour(kind: string, name: string): string {
        const key = kind + ":" + name;
        let colour = this.colours.get(key);
        if (!colour) {
            colour = this.host.colorPalette.getColor(key).value;
            this.colours.set(key, colour);
        }
        return colour;
    }

    private textColour(): string {
        return this.settings.labels.color.value.value || this.host.colorPalette.foreground.value;
    }

    // ------------------------------------------------------------------ mouse
    private listenToMouse() {
        const canvas = this.canvas.node();
        this.canvas
            .on("pointerdown", (event: PointerEvent) => {
                this.dragging = event.button ? null : this.nodeAt(event);
                this.dragged = false;
                if (this.dragging) {
                    canvas.setPointerCapture(event.pointerId);
                }
            })
            .on("pointermove", (event: PointerEvent) => {
                if (this.dragging) {
                    const [x, y] = this.toWorld(event);
                    this.dragging.fx = x;
                    this.dragging.fy = y;
                    if (this.simulation.nodes().length > COLLIDE_UP_TO) {
                        this.dragging.x = x;   // too large to re-lay-out smoothly on every frame: only this circle moves
                        this.dragging.y = y;
                    } else {
                        this.simulation.alphaTarget(DRAG_HEAT);
                        this.unhurried = true;
                        this.runLayout();
                    }
                    this.dragged = this.userMoved = true;
                    this.tree = null;
                    this.requestDraw(true);
                } else if (!this.lastMove) {       // at most one hover check per frame
                    requestAnimationFrame(() => {
                        const move = this.lastMove;
                        this.lastMove = null;
                        this.hover(move);
                    });
                    this.lastMove = event;
                } else {
                    this.lastMove = event;
                }
            })
            .on("pointerup", () => {
                if (this.dragging) {
                    // let the layout settle again, cooling at d3's usual rate: still within about three seconds
                    this.simulation.alphaTarget(0).alphaDecay(1 - Math.pow(0.001, 1 / 300));
                    if (!this.settings.layout.keepDragged.value) {
                        this.dragging.fx = this.dragging.fy = null;
                    }
                    this.dragging = null;
                }
            })
            .on("pointerleave", () => {
                this.hovered = this.hoveredLink = null;
                this.host.tooltipService.hide({ isTouchEvent: false, immediately: false });
                this.requestDraw();
            })
            .on("click", (event: MouseEvent) => {
                if (!this.dragged) {
                    this.pick(this.nodeAt(event));
                }
                this.dragged = false;
            });
    }

    private hover(event: MouseEvent) {
        if (!this.graph || this.dragging) {
            return;
        }
        const node = this.nodeAt(event);
        const link = node ? null : this.linkAt(event);
        if (node !== this.hovered || link !== this.hoveredLink) {
            this.hovered = node;
            this.hoveredLink = link;
            this.canvas.style("cursor", node || link ? "pointer" : null);
            this.requestDraw();
        }
        const number = new Intl.NumberFormat(this.host.locale, { maximumFractionDigits: 2 });
        const measures = (amount: number, count: number): VisualTooltipDataItem[] => [
            ...(this.graph.amountName ? [{ displayName: this.graph.amountName, value: number.format(amount) }] : []),
            ...(this.graph.countName ? [{ displayName: this.graph.countName, value: number.format(count) }] : []),
        ];
        const named = (n: Node) => !n.name || n.name === n.id ? n.id : `${n.name} (${n.id})`;
        let items: VisualTooltipDataItem[] = null;
        if (node) {
            items = [
                ...(node.name ? [{ displayName: "Name", value: node.name }] : []),
                ...(node.name !== node.id ? [{ displayName: "ID", value: node.id }] : []),
                ...(node.group ? [{ displayName: "Group", value: node.group }] : []),
                { displayName: "Links", value: node.degree.toLocaleString() },
            ];
        } else if (link) {
            items = [
                { displayName: "From", value: named(link.source) },
                { displayName: "To", value: named(link.target) },
                ...(link.type ? [{ displayName: "Link type", value: link.type }] : []),
                ...measures(link.amount, link.count),
            ];
        }
        if (items) {
            this.host.tooltipService.show({ coordinates: [event.clientX, event.clientY], isTouchEvent: false, dataItems: items, identities: [] });
        } else {
            this.host.tooltipService.hide({ isTouchEvent: false, immediately: false });
        }
    }

    private toWorld(event: MouseEvent): [number, number] {
        const box = this.canvas.node().getBoundingClientRect();
        return [(event.clientX - box.left - this.renderer.x) / this.renderer.k, (event.clientY - box.top - this.renderer.y) / this.renderer.k];
    }

    /** The circle under the mouse, if any. */
    private nodeAt(event: MouseEvent): Node | null {
        if (!this.graph || event.clientX === undefined) {
            return null;
        }
        if (!this.tree) {
            this.tree = quadtree<Node>().x(n => n.x).y(n => n.y).addAll(this.graph.largestFirst);
        }
        const [x, y] = this.toWorld(event);
        const slack = 4 / this.renderer.k;
        const nearest = this.tree.find(x, y, (this.graph.largestFirst[0]?.radius ?? 0) + slack);
        return nearest && Math.hypot(nearest.x - x, nearest.y - y) <= nearest.radius + slack ? nearest : null;
    }

    /** The link under the mouse, if any. */
    private linkAt(event: MouseEvent): Link | null {
        const [x, y] = this.toWorld(event);
        const k = this.renderer.k, reach = 4 / k;
        let best: Link | null = null, bestDistance = Infinity;
        for (const link of this.graph.links) {
            const s = link.source, t = link.target, far = reach + 30;  // 30 covers the widest bend and line
            if (!link.visible || (x < s.x - far && x < t.x - far) || (x > s.x + far && x > t.x + far)
                || (y < s.y - far && y < t.y - far) || (y > s.y + far && y > t.y + far)) {
                continue;
            }
            const g = linkGeometry(link);
            const margin = reach + link.width;
            if (x < Math.min(g[0], g[2], g[4]) - margin || x > Math.max(g[0], g[2], g[4]) + margin
                || y < Math.min(g[1], g[3], g[5]) - margin || y > Math.max(g[1], g[3], g[5]) + margin) {
                continue;
            }
            // follow the curve in short straight pieces
            let distance = Infinity, fromX = g[0], fromY = g[1];
            const pieces = link.lane ? 10 : 1;
            for (let i = 1; i <= pieces; i++) {
                const t = i / pieces, u = 1 - t;
                const toX = u * u * g[0] + 2 * u * t * g[2] + t * t * g[4];
                const toY = u * u * g[1] + 2 * u * t * g[3] + t * t * g[5];
                distance = Math.min(distance, distanceToSegment(x, y, fromX, fromY, toX, toY));
                fromX = toX;
                fromY = toY;
            }
            if (distance <= reach + link.width / (2 * Math.sqrt(k)) && distance < bestDistance) {
                best = link;
                bestDistance = distance;
            }
        }
        return best;
    }
}
