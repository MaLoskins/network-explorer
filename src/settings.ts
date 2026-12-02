"use strict";

/** The options shown in Power BI's Format pane. Each one is also declared in capabilities.json. */
import { formattingSettings } from "powerbi-visuals-utils-formattingmodel";

import Card = formattingSettings.SimpleCard;
import Colour = formattingSettings.ColorPicker;
import Number = formattingSettings.NumUpDown;
import Toggle = formattingSettings.ToggleSwitch;

/** The colours link types are given, in the order they are handed out. */
export const LINK_COLOURS = ["#E69F00", "#56B4E9", "#009E73", "#F0E442", "#D55E00", "#CC79A7", "#0072B2", "#B2DF8A"];

class CirclesCard extends Card {
    minSize = new Number({ name: "minSize", displayName: "Smallest radius", value: 3 });
    maxSize = new Number({ name: "maxSize", displayName: "Largest radius", value: 22 });
    spacing = new Number({ name: "spacing", displayName: "Gap kept round each node", value: 9 });

    name = "circles";
    displayName = "Nodes";
    slices = [this.minSize, this.maxSize, this.spacing];
}

class LinksCard extends Card {
    minWidth = new Number({ name: "minWidth", displayName: "Thinnest line", value: 0.75 });
    maxWidth = new Number({ name: "maxWidth", displayName: "Thickest line", value: 6 });
    arrows = new Toggle({ name: "arrows", displayName: "Arrowheads", value: true });
    // left empty, uncoloured links take the label colour
    otherColor = new Colour({ name: "otherColor", displayName: "Colour of uncoloured links", value: { value: "" } });
    otherOpacity = new Number({ name: "otherOpacity", displayName: "Opacity of uncoloured links (%)", value: 28 });
    colouredOpacity = new Number({ name: "colouredOpacity", displayName: "Opacity of coloured links (%)", value: 90 });

    name = "links";
    displayName = "Links";
    slices = [this.minWidth, this.maxWidth, this.arrows, this.otherColor, this.otherOpacity, this.colouredOpacity];
}

class LinkColoursCard extends Card {
    // the first link type picked in the visual gets colour 1, the second colour 2, and so on
    colours = LINK_COLOURS.map((value, i) => new Colour({ name: `colour${i + 1}`, displayName: `Colour ${i + 1}`, value: { value } }));

    name = "linkColours";
    displayName = "Link colours";
    slices = this.colours;
}

class LabelsCard extends Card {
    show = new Toggle({ name: "show", displayName: "Show", value: true });
    // left empty, the colour follows the report theme; the panels use the same colour
    color = new Colour({ name: "color", displayName: "Colour", value: { value: "" } });
    fontSize = new Number({ name: "fontSize", displayName: "Text size", value: 11 });
    // labels go to the largest circles first; more appear as the view is zoomed in
    maxShown = new Number({ name: "maxShown", displayName: "Maximum shown", value: 60 });

    name = "labels";
    displayName = "Labels";
    slices = [this.show, this.color, this.fontSize, this.maxShown];
}

class LayoutCard extends Card {
    repulsion = new Number({ name: "repulsion", displayName: "Push between nodes", value: 140 });
    reach = new Number({ name: "reach", displayName: "Distance the push reaches", value: 320 });
    linkDistance = new Number({ name: "linkDistance", displayName: "Length of links", value: 45 });
    gravity = new Number({ name: "gravity", displayName: "Pull towards the centre", value: 7 });
    // off: a dragged circle is let go when dropped and settles back into the layout. on: it stays where it was dropped
    keepDragged = new Toggle({ name: "keepDragged", displayName: "Dragged nodes stay where dropped", value: false });

    name = "layout";
    displayName = "Layout";
    slices = [this.repulsion, this.reach, this.linkDistance, this.gravity, this.keepDragged];
}

class PanelCard extends Card {
    show = new Toggle({ name: "show", displayName: "Show", value: true });
    width = new Number({ name: "width", displayName: "Width", value: 240 });
    fontSize = new Number({ name: "fontSize", displayName: "Text size", value: 12 });

    name = "panel";
    displayName = "Side panel";
    slices = [this.show, this.width, this.fontSize];
}

export class ExplorerSettings extends formattingSettings.Model {
    circles = new CirclesCard();
    links = new LinksCard();
    linkColours = new LinkColoursCard();
    labels = new LabelsCard();
    layout = new LayoutCard();
    panel = new PanelCard();
    cards = [this.circles, this.links, this.linkColours, this.labels, this.layout, this.panel];
}

/** A number setting, kept within sensible limits whatever was typed in. */
export function within(setting: formattingSettings.NumUpDown, lowest: number, highest: number): number {
    const value = globalThis.Number(setting.value);
    return isFinite(value) ? Math.max(lowest, Math.min(highest, value)) : lowest;
}
