"use strict";

/**
 * Draws the graph on a canvas. Links and circles are drawn in batches of one colour, anything outside
 * the visible area is skipped, and only a limited number of labels are drawn.
 */
import { Graph, Link, Node } from "./data";

/** Everything about how the graph should look right now. */
export interface View {
    groupColour: (group: string) => string;
    typeColour: (type: string) => string | null;   // null for a link type that has no colour of its own
    otherColour: string;            // colour of the links that have none of their own
    otherOpacity: number;
    colouredOpacity: number;
    arrows: boolean;
    textColour: string;
    showLabels: boolean;
    fontSize: number;
    maxLabels: number;
    selected: Node | null;
    neighbours: Set<Node> | null;   // the selected node and everything linked to it
    matches: Set<Node> | null;      // nodes that match the search
    hovered: Node | null;
    hoveredLink: Link | null;
}

const DIMMED = 0.1;
const ARROWS_UP_TO = 6000;      // beyond this many links on screen, arrowheads are left off
const MOVING_LINKS = 12000;     // while the view is moving, at most about this many links are drawn
const geometry = new Float64Array(6);

/**
 * The curve a link follows: start x, y; control point x, y; end x, y (written to a shared array).
 * It ends at the edge of the target circle, and bends sideways by its lane.
 */
export function linkGeometry(link: Link): Float64Array {
    const sx = link.source.x, sy = link.source.y, tx = link.target.x, ty = link.target.y;
    const dx = tx - sx, dy = ty - sy;
    const length = Math.hypot(dx, dy) || 1;
    const bend = link.lane * Math.min(length * 0.25, 28);
    const cx = (sx + tx) / 2 - dy / length * bend;
    const cy = (sy + ty) / 2 + dx / length * bend;
    const toEnd = Math.hypot(tx - cx, ty - cy) || 1;
    const stop = Math.min(link.target.radius + 1.5, toEnd);
    geometry[0] = sx; geometry[1] = sy; geometry[2] = cx; geometry[3] = cy;
    geometry[4] = tx - (tx - cx) / toEnd * stop;
    geometry[5] = ty - (ty - cy) / toEnd * stop;
    return geometry;
}

interface Batch { colour: string; coloured: boolean; opacity: number; width: number; links: Link[] }

export class Renderer {
    public x = 0;       // pan and zoom: screen = world * k + (x, y)
    public y = 0;
    public k = 1;
    public width = 0;
    public height = 0;
    private context: CanvasRenderingContext2D;
    private pixelRatio = 1;
    private labelWidths = new Map<string, number>();  // measuring text is slow, so each label is measured once
    private labelFont = "";

    constructor(private canvas: HTMLCanvasElement) {
        this.context = canvas.getContext("2d");
    }

    public resize(width: number, height: number) {
        this.pixelRatio = window.devicePixelRatio || 1;
        this.width = width;
        this.height = height;
        this.canvas.width = Math.max(1, Math.round(width * this.pixelRatio));
        this.canvas.height = Math.max(1, Math.round(height * this.pixelRatio));
        this.canvas.style.width = `${width}px`;
        this.canvas.style.height = `${height}px`;
    }

    /**
     * `moving` is true while the view is being panned, zoomed or laid out. A very large graph is then
     * drawn with only a sample of its links so that it keeps up; the full picture follows once it is still.
     */
    public draw(graph: Graph | null, view: View, moving = false) {
        const c = this.context, ratio = this.pixelRatio, k = this.k;
        c.setTransform(1, 0, 0, 1, 0, 0);
        c.clearRect(0, 0, this.canvas.width, this.canvas.height);
        if (!graph) {
            return;
        }
        c.setTransform(ratio * k, 0, 0, ratio * k, ratio * this.x, ratio * this.y);
        // the part of the world that is on screen, with a margin for circle radii
        const left = -this.x / k - 30, top = -this.y / k - 30;
        const right = (this.width - this.x) / k + 30, bottom = (this.height - this.y) / k + 30;
        const focus = view.selected ? view.neighbours : view.matches;

        // ---- links, batched by colour, thickness and whether they are dimmed
        const batches = new Map<string, Batch>();
        const every = moving ? Math.ceil(graph.visibleLinks / MOVING_LINKS) : 1;
        let onScreen = 0;
        for (let i = 0; i < graph.links.length; i++) {
            const link = graph.links[i];
            const s = link.source, t = link.target;
            if (!link.visible || (every > 1 && i % every && s !== view.selected && t !== view.selected)) {
                continue;
            }
            if ((s.x < left && t.x < left) || (s.x > right && t.x > right) || (s.y < top && t.y < top) || (s.y > bottom && t.y > bottom)) {
                continue;
            }
            onScreen++;
            const lit = !focus || (view.selected ? s === view.selected || t === view.selected : false);
            const width = Math.max(1, Math.round(link.width));
            const colour = view.typeColour(link.type);
            const key = colour + "|" + width + (lit ? "" : "|dim");
            let batch = batches.get(key);
            if (!batch) {
                batch = {
                    colour: colour ?? view.otherColour, coloured: !!colour, width, links: [],
                    opacity: !lit ? DIMMED * 0.6 : colour ? view.colouredOpacity : view.otherOpacity,
                };
                batches.set(key, batch);
            }
            batch.links.push(link);
        }
        const thin = 1 / Math.sqrt(k);              // lines thin out a little, not fully, as the view zooms in
        const arrows = view.arrows && onScreen <= ARROWS_UP_TO;
        const plainFirst = [...batches.values()].sort((a, b) => Number(a.coloured) - Number(b.coloured));
        for (const batch of plainFirst) {
            c.globalAlpha = batch.opacity;
            c.strokeStyle = c.fillStyle = batch.colour;
            c.lineWidth = batch.width * thin;
            c.beginPath();
            for (const link of batch.links) {
                const g = linkGeometry(link);
                c.moveTo(g[0], g[1]);
                if (link.lane) {
                    c.quadraticCurveTo(g[2], g[3], g[4], g[5]);
                } else {
                    c.lineTo(g[4], g[5]);
                }
            }
            c.stroke();
            if (arrows) {
                const size = (3.5 + batch.width) * thin;
                c.beginPath();
                for (const link of batch.links) {
                    const g = linkGeometry(link);
                    const fromX = link.lane ? g[2] : g[0], fromY = link.lane ? g[3] : g[1];
                    const d = Math.hypot(g[4] - fromX, g[5] - fromY) || 1;
                    const ux = (g[4] - fromX) / d, uy = (g[5] - fromY) / d;
                    c.moveTo(g[4], g[5]);
                    c.lineTo(g[4] - ux * size * 1.8 - uy * size * 0.7, g[5] - uy * size * 1.8 + ux * size * 0.7);
                    c.lineTo(g[4] - ux * size * 1.8 + uy * size * 0.7, g[5] - uy * size * 1.8 - ux * size * 0.7);
                    c.closePath();
                }
                c.fill();
            }
        }
        if (view.hoveredLink && view.hoveredLink.visible) {
            const link = view.hoveredLink, g = linkGeometry(link);
            c.globalAlpha = 1;
            c.strokeStyle = view.typeColour(link.type) ?? view.otherColour;
            c.lineWidth = (Math.round(link.width) + 2) * thin;
            c.beginPath();
            c.moveTo(g[0], g[1]);
            c.quadraticCurveTo(g[2], g[3], g[4], g[5]);
            c.stroke();
        }

        // ---- circles, batched by colour and whether they are dimmed
        const circles = new Map<string, Node[]>();
        for (const n of graph.largestFirst) {
            if (n.x < left || n.x > right || n.y < top || n.y > bottom) {
                continue;
            }
            const key = n.group + (!focus || focus.has(n) ? "" : "\u0000dim");
            const batch = circles.get(key);
            if (batch) {
                batch.push(n);
            } else {
                circles.set(key, [n]);
            }
        }
        for (const [key, batch] of circles) {
            c.globalAlpha = key.endsWith("\u0000dim") ? DIMMED : 1;
            c.fillStyle = view.groupColour(batch[0].group);
            c.beginPath();
            for (const n of batch) {
                c.moveTo(n.x + n.radius, n.y);
                c.arc(n.x, n.y, n.radius, 0, 6.2832);
            }
            c.fill();
        }
        c.globalAlpha = 1;
        for (const n of [view.hovered, view.selected]) {
            if (n && n.visible) {
                c.strokeStyle = view.textColour;
                c.lineWidth = 2 / k;
                c.beginPath();
                c.arc(n.x, n.y, n.radius + 2 / k, 0, 6.2832);
                c.stroke();
            }
        }

        // ---- labels, in screen pixels so the text stays the same size at any zoom
        if (view.showLabels) {
            this.drawLabels(graph, view, focus);
        }
    }

    /** Labels go to the nodes in focus first, then the largest, and never on top of one another. */
    private drawLabels(graph: Graph, view: View, focus: Set<Node> | null) {
        const c = this.context, k = this.k, size = view.fontSize;
        c.setTransform(this.pixelRatio, 0, 0, this.pixelRatio, 0, 0);
        c.font = `${size}px "Segoe UI", wf_segoe-ui_normal, helvetica, arial, sans-serif`;
        if (c.font !== this.labelFont) {
            this.labelFont = c.font;
            this.labelWidths.clear();
        }
        c.textAlign = "center";
        c.textBaseline = "top";
        c.fillStyle = view.textColour;
        const taken: number[] = [];   // left, top, right, bottom of every label drawn so far
        let drawn = 0, tried = 0;
        const place = (n: Node, always: boolean) => {
            const sx = n.x * k + this.x, sy = n.y * k + this.y, r = n.radius * k;
            if (sx < -60 || sx > this.width + 60 || sy < -20 || sy > this.height + 20 || (!always && r < 3.5)) {
                return;
            }
            if (!n.name) {
                return;  // this node was given a blank alias: it has no label
            }
            tried++;
            const label = n.name.length > 30 ? n.name.slice(0, 29) + "…" : n.name;
            let half = this.labelWidths.get(label);
            if (half === undefined) {
                half = c.measureText(label).width / 2;
                this.labelWidths.set(label, half);
            }
            const l = sx - half, t = sy + r + 2, rgt = sx + half, b = t + size;
            for (let i = 0; i < taken.length; i += 4) {
                if (l < taken[i + 2] && taken[i] < rgt && t < taken[i + 3] && taken[i + 1] < b) {
                    return;
                }
            }
            taken.push(l, t, rgt, b);
            c.globalAlpha = !focus || focus.has(n) ? 1 : 0.35;
            c.fillText(label, sx, t);
            drawn++;
        };
        for (const n of [view.selected, view.hovered]) {
            if (n && n.visible) {
                place(n, true);
            }
        }
        if (focus) {
            for (const n of graph.largestFirst) {
                if (drawn >= view.maxLabels) {
                    break;
                }
                if (focus.has(n)) {
                    place(n, true);
                }
            }
        }
        for (const n of graph.largestFirst) {
            if (drawn >= view.maxLabels || tried > view.maxLabels * 10) {  // in a crowded view, stop looking for gaps
                break;
            }
            place(n, false);
        }
        c.globalAlpha = 1;
    }
}
