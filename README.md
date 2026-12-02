# Network explorer

A Power BI custom visual that draws a table of links as a network. Each value in the Source and Target columns becomes a circle, and each row becomes a line between two of them. You can drag circles around, zoom, search for a node, and click one to see what it's connected to. Clicking a node also filters the rest of the report page.

I built it to trace transfers between blockchain addresses, but nothing in it depends on that. Any "who links to whom" table works.

## Building

```
npm ci
npm run package
```

This puts a `.pbiviz` file in `dist/`. To use it in Power BI Desktop, click the three dots in the Visualizations pane and choose "Import a visual from a file".

## Fields

Only Source and Target are required.

- **Source, Target**: the two ends of each link. Rows with the same value are the same node, so use IDs here rather than display names.
- **Source alias, Target alias**: the name to show instead of the ID. A blank alias means that node gets no label.
- **Link type**: pick up to eight types in the side panel to give them their own colour. Everything else is drawn faint, and you can hide it.
- **Source group, Target group**: colours the circles. Groups can be switched off in the side panel.
- **Amount, Count**: size the circles and lines. If you add both, a "Size by" switch appears. Without Count, each row counts as one.

## Things that might catch you out

- Rows where Source and Target are the same are skipped.
- Rows with the same Source, Target and Link type are merged into one line, with their Amount and Count added together.
- Only the biggest nodes get labels at first. More appear as you zoom in. Labels are cut off at 30 characters.
- Once a graph has more than a couple of thousand nodes, the layout gets rougher and circles can overlap. That keeps the page responsive.

## Code

- `src/data.ts` turns the table into nodes and links and works out sizes.
- `src/renderer.ts` draws everything on a canvas.
- `src/settings.ts` holds the Format pane options.
- `src/visual.ts` does the rest: layout, mouse handling, and the two panels.
