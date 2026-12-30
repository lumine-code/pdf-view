function bindPageQueue(view) {
  const { pdfViewer, renderScheduler: scheduler } = view;
  // pagesinit triggers a synchronous update at the default scale. Defer
  // visibility calculation and render requests until the final scroll.
  const update = pdfViewer.update.bind(pdfViewer);
  pdfViewer.update = () => {
    if (view.destroyed || view.reloadPreview.positioning || scheduler.suspended) return;
    update();
    // PDF.js does not dispatch updateviewarea if no sheets intersect the viewport.
    view.reloadPreview.revealIfReady();
    view.navigationPreview.revealIfReady();
  };
  const queue = pdfViewer.renderingQueue;
  // A draw finishing after a tab switch asks for the next page directly.
  // Stop before PDF.js measures the hidden column or fetches a neighbor.
  const forceRendering = pdfViewer.forceRendering.bind(pdfViewer);
  pdfViewer.forceRendering = (visible) => {
    if (view.destroyed || view.reloadPreview.positioning || scheduler.suspended) return false;
    if (visible) {
      scheduler.visible = visible.ids;
      view.searchAdapter.setVisiblePages(visible);
    }
    return forceRendering(visible);
  };
  // PDF.js chooses a sheet synchronously, then awaits getPage before
  // entering renderView. A reversal can replace that choice while the
  // worker is busy. Don't let a late sheet take priority from the viewport.
  let requestedPage;
  const getHighestPriority = queue.getHighestPriority.bind(queue);
  queue.getHighestPriority = (visible, ...args) => {
    const next = scheduler.prioritize(getHighestPriority(visible, ...args), visible);
    if (next && next === requestedPage && !next.pdfPage) return null;
    requestedPage = next;
    return next;
  };
  const renderView = queue.renderView.bind(queue);
  queue.renderView = (pageView) => {
    if (pageView !== requestedPage) return false;
    requestedPage = null;
    // A completed asynchronous page request can outlive setDocument(null).
    // Only views belonging to the current document may enter the queue.
    if (
      view.destroyed ||
      scheduler.suspended ||
      pdfViewer.getPageView(pageView.id - 1) !== pageView
    )
      return false;
    if (view.reloadPreview.positioning || view.resizePreview.active || view.zoomAnimation.active)
      return false;
    view.pageWindow.mount(pageView);
    const rendering = renderView(pageView);
    if (rendering) scheduler.resumeCanvas(pageView.renderTask);
    return rendering;
  };
  view.eventBus.on("pagesdestroy", () => {
    requestedPage = null;
    scheduler.releaseDocument();
    pdfViewer.l10n.destroy();
    view.reloadPreview.retainPages();
    view.pageWindow.release();
  });
}
module.exports = bindPageQueue;
