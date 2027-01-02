# pdf-view

View PDF files directly in the editor.

The Metadata panel reads page counts, document information and available XMP fields from the loaded PDF, refreshing when the document reloads.

Built on Mozilla's PDF.js with native controls, document search and outline navigation.

## Features

- **Native controls**: compact viewing controls follow the active theme, with smooth panning and a themed preview background.
- **Zoom**: Automatic Zoom fits width up to 100%, Fit Width fills the pane horizontally, and Fit to View fits the whole sheet. All three follow the visible page and adapt to pane size or rotation. The zoom menu also offers fixed levels.
- **Mixed page sizes**: all pages share a horizontal centerline, with page navigation and vertical scrolling bringing offscreen sheets into view.
- **PDF.js components**: renders selectable text, links and existing annotations without an iframe or the generic viewer application.
- **Navigation**: supplies bookmarks and current-section information to the navigation panel.
- **Search**: supplies read-only document search to the search panel.
- **Scrollmap**: shows outline headings and matching pages through the shared overview widget, with only top-level headings shown by default.
- **SyncTeX**: opens the corresponding source position from the context menu when a SyncTeX service is available.
- **Source builds**: rebuilds the document associated with the PDF through its registered compiler provider.
- **Auto-reload**: keeps the loaded PDF readable while its file is rebuilt, preserves the current view when refreshing and pauses reloads while its PDF artifact is being built.
- **Large documents** use on-demand reads from a private disk snapshot. The viewer keeps nearby sheets and the PDF.js canvas buffer in the document while using an index of page sizes for distant destinations.

![Read a generated signal report in the PDF viewer.](.github/demo.png)

## Installation

To install `pdf-view` search for it in the Install pane of the Lumine settings, or run the command `lumine --install lumine-code/pdf-view`.

## Commands

Commands available in `.pdf-view`:

- `pdf-view:previous-page`: go to the previous page,
- `pdf-view:next-page`: go to the next page,
- `pdf-view:first-page`: go to the first page,
- `pdf-view:last-page`: go to the last page,
- `pdf-view:zoom-in`: zoom in smoothly,
- `pdf-view:zoom-out`: zoom out smoothly,
- `pdf-view:zoom-next-level`: increase zoom to the next preset level,
- `pdf-view:zoom-previous-level`: decrease zoom to the previous preset level,
- `pdf-view:automatic-zoom`: fit the page width up to 100%,
- `pdf-view:fit-width`: fit the page width to the viewer,
- `pdf-view:fit-to-view`: fit the whole page in the viewer,
- `pdf-view:zoom-100`: show the page at 100%,
- `pdf-view:rotate-clockwise`: rotate clockwise,
- `pdf-view:rotate-counterclockwise`: rotate counterclockwise,
- `pdf-view:select-tool`: enable text selection,
- `pdf-view:hand-tool`: enable dragging to pan,
- `pdf-view:scroll-up`: scroll up smoothly,
- `pdf-view:scroll-down`: scroll down smoothly,
- `pdf-view:scroll-left`: scroll left smoothly,
- `pdf-view:scroll-right`: scroll right smoothly,
- `pdf-view:scroll-step-up` and `pdf-view:scroll-step-down`: use Alt+Page Up or Alt+Page Down to scroll a quarter of the viewport by default,
- `pdf-view:scroll-step-up-precisely` and `pdf-view:scroll-step-down-precisely`: add Shift for a quarter of the normal step and speed,
- `pdf-view:page-up`: scroll up by one viewport,
- `pdf-view:page-down`: scroll down by one viewport,
- `pdf-view:refresh`: reload the PDF and preserve the current view,
- `pdf-view:copy`: copy selected text,
- `pdf-view:synctex`: open the source at the clicked PDF position,
- `pdf-view:compile`: compile the associated source document (F12),
- `pdf-view:toggle-compile-on-save`: toggle automatic compilation for the associated source (Alt+F12).

## Usage

Page and zoom controls appear to the right of the file path in Breadcrumbs. If the bar is hidden or unavailable, the controls float over the top of the PDF. In a narrow split, use Home and End for the first and last pages or scroll over the zoom percentage to adjust the scale.

The breadcrumb bar also shows Undo and Redo when space permits. Both remain disabled because PDF View is read-only.

Markdown links such as `[Section](guide.pdf#page=9)` open the specified page. You can also use `#page=9&zoom=125` to set the zoom or `#nameddest=Introduction` to follow a named destination. Following the same link again returns to its destination even after you scroll away.

Each split has its own page and zoom controls. The controls follow the pane when you detach it into another window or bring it back.

Press F12 in a PDF to compile its associated source, or Alt+F12 to toggle compile-on-save. The Compile on Save menu state follows that source's provider. PDF View asks registered build providers to identify the source when a document opens, reloads or changes, when providers change, and again before either action. LaTeX Tools and Typst Tools resolve their own documents and invoke the shared Tasks service; PDF View does not call it directly. Source hints survive splitting and restoring a PDF pane, and providers verify them when resolving the document. Both actions require a unique owning provider and leave focus and Tasks panel visibility unchanged.

Opening another PDF in a pending preview reuses its pane item and native controls. The replacement is prepared before the displayed document changes; keeping the tab, closing it or starting another opening cancels an unfinished replacement.

## Customization

Adjust the viewer background in your stylesheet:

```css
.pdf-view .pdf-view-container {
  background-color: var(--pane-item-background-color);
}
```

## Services

- [`breadcrumbs.controls`](https://github.com/lumine-code/breadcrumbs/blob/master/docs/breadcrumbs.controls.md) provides page and zoom controls for each pane.
- [`pdf-view`](docs/pdf-view.md): provided to open PDF panes and navigate their documents.
- `navigation.adapter`: provided to expose bookmarks through the navigation panel.
- `search.adapter`: provided to search the PDF through the search panel.
- `invert-colors.provider`: provided to invert document pages without changing the controls.
- `scrollmap.widget`: consumed to draw document and search markers beside the native scrollbar.
- [`pdf-view.build-provider`](docs/pdf-view.build-provider.md): consumed to resolve source ownership, compile documents, manage compile-on-save and pause PDF reloads while their output is being written.
- `latex.synctex`: consumed to map a clicked PDF position to its source.
- `background-tips.provider`: provided to describe PDF viewing in the empty workspace.

## Development

Run `npm ci --ignore-scripts` inside this directory, then `npm test` to run both suites. Use `npm run test:unit` for standalone Node tests in `test/unit/` or `npm run test:integration` for tests in `test/integration/` that open a Lumine window. Both use `node:test`. The local launcher `node scripts/test.js` runs the integration suite against the sibling editor source or `LUMINE_RESOURCE_PATH` and removes its temporary profile after the run.

Run `node scripts/preview.js "C:/path/to/document.pdf"` to open an isolated preview with the local navigation, search and Tasks packages. The launcher prints the location of the temporary profile containing the preview log and process ID.

## Performance

In the vertical single-column layout, PDFs with 256 or more pages use a moving window of paper elements. A page keeps its PDF.js identity and coordinates after leaving the window. Bookmarks and search markers use those coordinates without mounting pages. Spreads, other layouts and PDF.js's single-page mode for documents over 10,000 pages use the native layout.

The adapter in `lib/pdfjs.js` exposes the paper initializer from the pinned PDF.js viewer, supplies mounted pages to its visibility calculation and mounts a destination before PDF.js scrolls to it. When updating PDF.js, check `test/integration/page-window.test.js` and compare the benchmark's `initialMountedPages` and `jumps[].mountedPages`. If the adapter cannot recognize the relevant code, the viewer uses its original layout.

Covered tabs share a 16,777,216 pixel allowance for offscreen page canvases, including unfinished prefetches (about 64 MiB at four bytes per pixel). The last visible sheets of each tab, active panes and navigation previews are separate. The viewer frees older spare pages during idle time, up to three per callback. If a late scroll invalidates the last visible range, cleanup skips that tab until its position is known again.

Run `node scripts/test.js benchmark/canvas-cache.test.js` to measure the retained pixel count across twelve documents and verify that the first frame reuses each visible canvas at both scroll offsets. Canvas area measures page images only. It does not include PDF workers, decoded resources or compositor copies.

After zooming out, the rendering queue fills blank visible pages before sharpening existing images. In a vertical column, a previously painted neighbor keeps its scaled image until it comes within one viewport of the visible area. The first draw of an unseen neighbor still runs ahead of scrolling.

When another tab covers a PDF, drawing pauses at the next PDF.js render callback. The queue resumes that task only when it selects the same sheet again. A page jump keeps its last complete picture while the tab is hidden and until the destination can replace it on return. The timeout for a stalled jump runs only while the picture is visible.

On return, a complete text page with up to 256 drawing commands and 1024 glyphs can resume before the next animation frame. Images, paths and longer pages keep the regular frame schedule so the preview can appear promptly. The per-task adapter in `lib/pdfjs.js` also checks visibility before an already queued frame draws. When updating PDF.js, verify the task hooks with `test/integration/page-render-scheduler.test.js` and run `node scripts/test.js benchmark/tab-return.test.js` to compare the first frame and the complete sheet for text and vector pages.

The resumed page can show its canvas before the selectable text layer starts on the next frame. Search highlights and active selections bypass this delay. Switching tabs again suspends the text request until the PDF is visible.

PDF.js 6.5.438 can discard the visible canvas when a draw is interrupted. The cancellation adapter keeps the last image on screen, including a partial first paint, and releases the temporary drawing surface. When upgrading PDF.js, run the interrupted draw tests in `test/integration/zoom.test.js` without the adapter to check whether it can be removed.

Set `PDF_VIEW_BENCH_FILE` to the absolute path of a local PDF and run `node scripts/test.js benchmark/performance.test.js`. Set `PDF_VIEW_BENCH_OUTPUT` to choose where to write the JSON report. By default the test writes `performance.json` in a temporary directory and prints its path. Reports contain timings, byte counts, page counts and memory usage without the document path, contents or query. The supplied test document stays outside this repository.

`zoomMs` measures the animation. `zoomPaintMs` includes the wait for all visible sheets to finish drawing. `zoomDraws` and `zoomDrawPixels` count canvas draws started during that longer interval and their total pixel area, including any interrupted work.

## Contributing

Got ideas to make this package better, found a bug, or want to help add new features? Just drop your thoughts on GitHub. Any feedback is welcome!
