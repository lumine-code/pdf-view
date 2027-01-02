// The PDF.js component owns the pages; the host owns the viewing controls.
const ZOOM_LEVELS = require("./zoom-levels");
const { ZOOM_MODES, isZoomChoiceSelected } = require("./zoom-state");

const BUTTON_ICONS = {
  "first-page": "first",
  "previous-page": "previous",
  "next-page": "next",
  "last-page": "last",
  "zoom-out": "minus",
  "zoom-in": "plus",
};

class Toolbar {
  constructor(view) {
    this.view = view;
    this.document = view.element.ownerDocument;
    this.disposables = [];
    this.buttons = new Map();
    this.element = this.document.createElement("div");
    this.element.className = "pdf-view-controls";
    this.element.setAttribute("role", "toolbar");
    this.element.setAttribute("aria-label", "PDF viewing controls");
    this.group = this.document.createElement("div");
    this.group.className = "pdf-view-controls-group btn-group breadcrumbs-control-row";
    // Only a narrow pane needs a rail. A document track would cover Last page.
    this.group.dataset.scrollbarKind = "inline";
    const left = this.document.createElement("span");
    left.className = "pdf-view-controls-spacer";
    const right = left.cloneNode();
    this.element.append(left, this.group, right);
    this.listen(this.element, "mousedown", (event) => {
      // Outside the viewer this event no longer reaches its activation handler.
      if (this.element.parentElement !== this.view.element) this.view.activate(event);
    });
    this.listen(this.group, "contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.view.captureContext(event);
    });

    this.addButton("first-page", "<<", "First page");
    this.addButton("previous-page", "<", "Previous page");
    this.addButton("zoom-out", "-", "Zoom out");
    const pageField = this.document.createElement("label");
    pageField.className = "pdf-view-page-field btn breadcrumbs-field breadcrumbs-counter";
    this.pageInput = this.document.createElement("input");
    this.pageInput.className = "pdf-view-page-input native-key-bindings";
    this.pageInput.type = "number";
    this.pageInput.min = "1";
    this.pageInput.step = "1";
    this.pageInput.setAttribute("aria-label", "Page number");
    this.pageInput.setAttribute("inputmode", "numeric");
    this.pageCount = this.document.createElement("span");
    this.pageCount.className = "pdf-view-page-count breadcrumbs-total";
    pageField.append(this.pageInput, this.pageCount);
    this.group.append(pageField);
    this.listen(
      pageField,
      "wheel",
      (event) => {
        if (
          this.pageInput.disabled ||
          this.view.destroyed ||
          event.defaultPrevented ||
          !Number.isFinite(event.deltaY) ||
          event.deltaY === 0
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        this.view.goToPage(this.view.getCurrentPage() + Math.sign(event.deltaY));
        this.pageInput.value = String(this.view.getCurrentPage());
      },
      { passive: false },
    );
    this.listen(this.pageInput, "focus", () => this.pageInput.select());
    this.listen(this.pageInput, "change", () => {
      // Chromium can fire change while the host is removing a focused field.
      // Let the move finish before treating that blur as a page request.
      const host = this.element.parentElement;
      queueMicrotask(() => {
        if (this.view && this.element.parentElement === host) this.commitPage(false);
      });
    });
    this.listen(this.pageInput, "keydown", (event) => {
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") this.commitPage(true);
        else {
          this.pageInput.value = String(this.view.getViewState().page || 1);
          this.view.focus();
        }
      }
    });
    this.scaleField = this.document.createElement("label");
    this.scaleField.className = "pdf-view-zoom-value btn breadcrumbs-field breadcrumbs-zoom";
    this.scaleField.dataset.action = "automatic-zoom";
    this.scaleInput = this.document.createElement("input");
    this.scaleInput.className = "pdf-view-zoom-input native-key-bindings";
    this.scaleInput.type = "text";
    this.scaleInput.inputMode = "decimal";
    this.scaleInput.setAttribute("aria-label", "Zoom percentage");
    this.scaleInput.setAttribute("aria-haspopup", "menu");
    this.scaleInput.setAttribute("aria-expanded", "false");
    this.scaleField.append(this.scaleInput);
    this.group.append(this.scaleField);
    const scaleTooltip = lumine.tooltips.add(this.scaleField, {
      title: "Edit zoom percentage. Middle-click for Automatic Zoom. Right-click for zoom levels.",
      keyBindingCommand: "pdf-view:automatic-zoom",
      keyBindingTarget: this.view.element,
    });
    this.disposables.push(() => scaleTooltip.dispose());

    this.listen(this.scaleInput, "focus", () => {
      this.scaleEditStart = this.scaleInput.value;
      this.scaleInput.select();
    });
    this.listen(this.scaleInput, "blur", () => (this.scaleInput.value = this.lastScaleText));
    this.listen(this.scaleInput, "keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Enter" || event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter") this.commitScale();
        else this.view.focus();
      } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
        event.preventDefault();
        event.stopPropagation();
        this.toggleZoomMenu();
      }
    });
    this.listen(this.scaleField, "mousedown", (event) => {
      // Select the whole value on entry, then let the user place the caret.
      if (
        event.button === 1 ||
        (event.button === 0 && this.scaleInput.ownerDocument.activeElement !== this.scaleInput)
      )
        event.preventDefault();
    });
    const resetZoom = (event) => {
      if (event.button !== 1 || this.scaleInput.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      this.view.focus();
      lumine.commands.dispatch(this.view.element, "pdf-view:automatic-zoom");
    };
    this.listen(this.scaleField, "click", (event) => {
      if (
        event.button === 0 &&
        !this.scaleInput.disabled &&
        this.scaleInput.ownerDocument.activeElement !== this.scaleInput
      ) {
        event.preventDefault();
        this.scaleInput.focus({ preventScroll: true });
      } else resetZoom(event);
    });
    this.listen(this.scaleField, "auxclick", resetZoom);
    this.listen(
      this.scaleField,
      "wheel",
      (event) => {
        if (
          this.scaleInput.disabled ||
          this.view.destroyed ||
          event.defaultPrevented ||
          !Number.isFinite(event.deltaY) ||
          event.deltaY === 0
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const pixels =
          event.deltaY *
          (event.deltaMode === 1
            ? 16
            : event.deltaMode === 2
              ? this.view.viewport.clientHeight
              : 1);
        this.view.zoomBy(Math.exp(-pixels * 0.002));
      },
      { passive: false },
    );
    this.listen(this.scaleField, "contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.view.captureContext(event);
      this.toggleZoomMenu();
    });
    this.addButton("zoom-in", "+", "Zoom in");
    this.addButton("next-page", ">", "Next page");
    this.addButton("last-page", ">>", "Last page");
    this.update();
  }

  createBreadcrumbControls(document, createIcon) {
    // Keep the live fields and their preview updates with the viewer. Only
    // the host belongs to the current breadcrumb bar.
    if (!this.historyButtons) {
      for (const [action, icon] of Object.entries(BUTTON_ICONS)) {
        this.buttons.get(action).append(createIcon(icon));
      }
      this.historyButtons = [
        this.createHistoryButton("undo", "Undo", createIcon),
        this.createHistoryButton("redo", "Redo", createIcon),
      ];
    }
    const element = document.createElement("div");
    element.className = "pdf-view-breadcrumb-controls";
    if (this.covered) {
      this.covered = false;
      element.append(this.element);
    } else {
      this.moveTo(element);
    }
    return {
      element,
      dispose: () => {
        if (this.element.parentElement !== element || !this.view || this.view.destroyed) return;
        if (this.view.paneInactive) {
          // Keep the bar's order while covered. The viewer already observes
          // tab reveals and can restore the overlay if the service goes away.
          this.covered = true;
          this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
          this.element.remove();
          this.update();
        } else this.moveTo(this.view.element);
      },
    };
  }

  resumeOverlay() {
    if (!this.covered || this.view.paneInactive) return;
    this.covered = false;
    this.moveTo(this.view.element);
  }

  didAttachToWindow(document) {
    // The pane adopts mounted nodes. A covered toolbar and the unused
    // history buttons of a floating toolbar can be outside that subtree.
    this.document = document;
    if (this.covered) {
      if (this.element.ownerDocument !== document) document.adoptNode(this.element);
      this.resumeOverlay();
    }
    for (const button of this.historyButtons ?? []) {
      if (!button.parentNode && button.ownerDocument !== document) document.adoptNode(button);
    }
  }

  moveTo(parent) {
    this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
    const overlay = parent === this.view.element;
    const minus = this.buttons.get("zoom-out");
    const next = this.buttons.get("next-page");
    const last = this.buttons.get("last-page");
    // Keep tab order in sync with the two layouts. In the bar, group each
    // field with its own arrows, leaving the floating toolbar unchanged.
    if (overlay) {
      for (const button of this.historyButtons) button.remove();
      this.pageInput.parentElement.before(minus);
      this.group.append(next, last);
    } else {
      this.scaleField.before(next, last, minus);
      this.group.append(...this.historyButtons);
    }
    for (const control of this.group.children) control.classList.toggle("btn", overlay);
    parent.append(this.element);
    this.update();
  }

  listen(element, name, callback, options) {
    element.addEventListener(name, callback, options);
    this.disposables.push(() => element.removeEventListener(name, callback, options));
  }

  createButton(action, title) {
    const button = this.document.createElement("button");
    button.type = "button";
    button.className = "native-key-bindings breadcrumbs-button";
    if (action === "zoom-out" || action === "undo") button.classList.add("breadcrumbs-divider");
    button.dataset.action = action;
    button.setAttribute("aria-label", title);
    return button;
  }

  createHistoryButton(action, title, createIcon) {
    // Document editing is unavailable. Keep these out of the viewer commands
    // and their readiness updates, even after a page or zoom change.
    const button = this.createButton(action, title);
    button.append(createIcon(action));
    button.disabled = true;
    const tooltip = lumine.tooltips.add(button, {
      title: `${title} is unavailable because PDF View is read-only.`,
    });
    this.disposables.push(() => tooltip.dispose());
    return button;
  }

  addButton(action, text, title) {
    const button = this.createButton(action, title);
    button.classList.add("btn");
    const caption = this.document.createElement("span");
    caption.textContent = text;
    button.append(caption);
    this.listen(button, "mousedown", (event) => event.preventDefault());
    this.listen(button, "click", (event) => {
      const keyboardFocus = event.detail === 0 && button.ownerDocument.activeElement === button;
      lumine.commands.dispatch(this.view.element, `pdf-view:${action}`);
      if (!keyboardFocus) this.view.focus();
    });
    const tooltip = lumine.tooltips.add(button, {
      title,
      keyBindingCommand: `pdf-view:${action}`,
      keyBindingTarget: this.view.element,
    });
    this.disposables.push(() => tooltip.dispose());
    this.buttons.set(action, button);
    this.group.append(button);
    return button;
  }

  toggleZoomMenu() {
    if (this.zoomMenu) {
      this.zoomMenu.close({ cancelled: true });
      return;
    }
    const state = this.view.getViewState();
    if (!state.pageCount) return;
    const template = ZOOM_MODES.map((preset) => ({
      label: preset.label,
      type: "radio",
      checked: isZoomChoiceSelected(state, { mode: preset.value }),
      command: `pdf-view:${preset.command}`,
    }));
    template.push({ type: "separator" });
    for (const scale of ZOOM_LEVELS) {
      template.push({
        label: `${scale * 100}%`,
        type: "radio",
        checked: isZoomChoiceSelected(state, { scale }),
        command: scale === 1 ? "pdf-view:zoom-100" : "pdf-view:set-zoom",
        commandDetail: scale === 1 ? undefined : { scale },
        keyBindingLabel: scale === 1 ? "0" : undefined,
      });
    }
    const menu = lumine.menu.showPopup({
      template,
      target: this.view.element,
      anchor: this.scaleField,
      placement: "below",
      alignment: "left",
      restoreFocusTarget: this.view.viewport,
      autoSelectFirstItem: true,
      className: "pdf-view-zoom-menu",
    });
    this.zoomMenu = menu;
    this.scaleInput.setAttribute("aria-expanded", "true");
    menu.onDidClose(() => {
      if (this.zoomMenu !== menu) return;
      this.zoomMenu = null;
      this.scaleInput.setAttribute("aria-expanded", "false");
    });
  }

  commitPage(focus) {
    const state = this.view.getViewState();
    const entered = Number(this.pageInput.value);
    const page =
      Number.isInteger(entered) && entered >= 1
        ? Math.min(entered, state.pageCount || 1)
        : state.page || 1;
    if (page !== state.page) this.view.goToPage(page);
    this.pageInput.value = String(page);
    if (focus) this.view.focus();
  }

  commitScale() {
    const value = this.scaleInput.value;
    this.view.focus();
    if (value === this.scaleEditStart) return this.view.stopAdaptiveZoom();
    const match = /^\s*(\d+(?:[.,]\d*)?|[.,]\d+)\s*%?\s*$/.exec(value);
    if (match) {
      const scale = Number(match[1].replace(",", ".")) / 100;
      lumine.commands.dispatch(this.view.element, "pdf-view:set-zoom", { scale });
    }
  }

  update() {
    const state = this.view.getViewState();
    const ready = state.pageCount > 0;
    if (this.lastLoading !== Boolean(state.loading)) {
      this.lastLoading = Boolean(state.loading);
      this.element.classList.toggle("is-loading", this.lastLoading);
      this.element.setAttribute("aria-busy", String(this.lastLoading));
    }
    if (this.pageInput.disabled !== !ready) this.pageInput.disabled = !ready;
    const pageText = ready ? String(state.page) : "";
    if (
      this.element.ownerDocument.activeElement !== this.pageInput &&
      this.pageInput.value !== pageText
    ) {
      this.pageInput.value = pageText;
    }
    if (this.lastPageCount !== state.pageCount) {
      this.pageInput.max = String(state.pageCount || 1);
      this.pageInput.parentElement.style.setProperty(
        "--breadcrumbs-digits",
        `${Math.max(2, this.pageInput.max.length)}ch`,
      );
      this.pageCount.textContent = `/ ${state.pageCount || "–"}`;
      this.lastPageCount = state.pageCount;
    }
    const displayedScale = state.displayScale ?? state.scale;
    const scaleText = ready && displayedScale > 0 ? `${Math.round(displayedScale * 100)}%` : "–";
    this.lastScaleText = scaleText;
    if (this.scaleInput.disabled !== !ready) this.scaleInput.disabled = !ready;
    if (
      this.element.ownerDocument.activeElement !== this.scaleInput &&
      this.scaleInput.value !== scaleText
    ) {
      this.scaleInput.value = scaleText;
    }
    const zoomMode = state.zoomMode || state.scaleValue;
    if (this.scaleField.dataset.zoomMode !== zoomMode) this.scaleField.dataset.zoomMode = zoomMode;
    this.scaleField.classList.toggle("selected", ["auto-width", "auto"].includes(zoomMode));
    for (const [action, button] of this.buttons) {
      const disabled =
        !ready ||
        (["previous-page", "first-page"].includes(action) && state.page <= 1) ||
        (["next-page", "last-page"].includes(action) && state.page >= state.pageCount);
      if (button.disabled !== disabled) button.disabled = disabled;
    }
  }

  destroy() {
    this.zoomMenu?.close({ cancelled: true, restoreFocus: false });
    for (const dispose of this.disposables.splice(0)) dispose();
    this.element.remove();
    this.buttons.clear();
    this.view = null;
  }
}

module.exports = Toolbar;
