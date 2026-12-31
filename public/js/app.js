/* eslint-disable import/unambiguous -- served directly to the browser as a classic script */

/* Mirror of STATUS_TONES in src/ui/html.tsx; queue badges carry
   data-badge-status so a poll can keep the tone class in sync. */
const queueStatusTone = (status) => {
  const tones = {
    available: "success",
    imported: "success",
    completed: "success",
    confirmed: "success",
    downloading: "info",
    grabbed: "info",
    running: "info",
    wanted: "warning",
    missing: "neutral",
    pending: "warning",
    paused: "warning",
    skipped: "neutral",
    failed: "danger",
    error: "danger",
    deleted: "neutral",
  };
  return tones[String(status || "").toLowerCase()] || "neutral";
};

// Rows without a value sort after the others in both directions.
const compareSortValues = (first, second, { descending = false, text = false } = {}) => {
  const read = (raw) => {
    const value = String(raw ?? "").trim();
    if (text) {
      return value === "" || value === "—" ? null : value;
    }
    const number = Number.parseFloat(value.replaceAll(",", ""));
    return Number.isFinite(number) ? number : null;
  };
  const a = read(first);
  const b = read(second);
  if (a === null || b === null) {
    return Number(a === null) - Number(b === null);
  }
  const order = text ? a.localeCompare(b, undefined, { numeric: true }) : a - b;
  return descending ? -order : order;
};

// Mirror of sinceLabel in src/modules/downloads/display.ts.
const sinceLabel = (time, now = Date.now()) => {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  let count = minutes;
  let unit = "minute";
  if (minutes >= 1440) {
    count = Math.floor(minutes / 1440);
    unit = "day";
  } else if (minutes >= 60) {
    count = Math.floor(minutes / 60);
    unit = "hour";
  }
  return `${String(count)} ${unit}${count === 1 ? "" : "s"} ago`;
};

const readStored = (key) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};

/** Single-key shortcuts can be turned off, for speech input and keys pressed by accident. */
const SHORTCUTS_KEY = "cevarr-single-key-shortcuts";
const shortcutsOn = () => readStored(SHORTCUTS_KEY) !== "off";

const writeStored = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage can be unavailable in private contexts */
  }
};

/* Sorting controls of each sortable table, by table. */
const tableSorters = new Map();

const isFailedRow = (row) => Number(row.querySelector('[data-badge-status="failed"]') !== null);

// Moving a row drops keyboard focus, so rows move only when their order changed.
const reorderRows = (body, ordered) => {
  if (ordered.every((row, index) => row === body.rows[index])) {
    return;
  }
  const held = body.contains(document.activeElement) ? document.activeElement : null;
  body.append(...ordered);
  held?.focus({ preventScroll: true });
};

// Where a row's button or link goes, to find it again after a swap.
const actionTarget = (control) => control.closest("form")?.getAttribute("action") ?? control.getAttribute("href");

// Swap a row's actions for newer ones, keeping focus on the matching control.
const replaceActions = (cell, fresh) => {
  const held = cell.contains(document.activeElement) ? document.activeElement : null;
  const heldTarget = held ? actionTarget(held) : null;
  cell.replaceChildren(...fresh.childNodes);
  if (!held) {
    return;
  }
  const controls = [...cell.querySelectorAll("button, a[href]")];
  const next = controls.find((control) => actionTarget(control) === heldTarget) ?? controls[0];
  next?.focus({ preventScroll: true });
};

/** A phone leaves out what holds nothing. A cell that updates itself may fill later. */
const isBlankCell = (cell) =>
  ["", "—"].includes((cell.textContent || "").trim()) &&
  !cell.dataset.field &&
  !cell.querySelector("[data-field], input, button, img, svg");

const labelCell = (cell, headers) => {
  if (isBlankCell(cell)) {
    cell.dataset.blank = "";
  }
  if (Object.hasOwn(cell.dataset, "label")) {
    return;
  }
  cell.dataset.label = cell.hasAttribute("colspan") ? "" : headers[cell.cellIndex] || "";
};

const labelTables = (scope) => {
  const tables = (scope || document).querySelectorAll("table.table");
  for (const table of tables) {
    if (!table.tHead || table.tBodies.length === 0) {
      continue;
    }
    const headerRow = table.tHead.rows.item(0);
    if (!headerRow) {
      continue;
    }
    const headers = Array.from(headerRow.cells, (cell) => (cell.textContent || "").replaceAll(/[↑↓↕]/gu, "").trim());
    for (const body of table.tBodies) {
      for (const row of body.rows) {
        if (row.querySelector("th")) {
          continue;
        }
        for (const cell of row.cells) {
          labelCell(cell, headers);
        }
      }
    }
  }
};

const isTypingTarget = (target) => {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return target.matches("input, textarea, select") || target.isContentEditable;
};

// A form with fields to read stays on the page; what a row offers as an extra choice does not count.
const hasVisibleFields = (form) =>
  [...form.elements].some(
    (field) => field.matches("input:not([type=hidden]), select, textarea") && !field.closest(".confirm-option"),
  );

// `{name}` in a question is what the field of that name holds.
const confirmQuestion = (form, template) =>
  template.replaceAll(/\{(?<name>\w+)\}/gu, (placeholder, name) => {
    const field = form.elements.namedItem(name);
    if (!field) {
      return placeholder;
    }
    const option = field.selectedOptions?.[0];
    if (option) {
      return option.dataset.confirmName ?? option.textContent.trim();
    }
    const value = field.value.trim();
    const unit = field.dataset.confirmUnit;
    return unit ? `${value} ${unit}${value === "1" ? "" : "s"}` : value;
  });

const restoreConfirmForm = (armed) => {
  armed.proxy?.remove();
  delete armed.form.dataset.confirmed;
  delete armed.form.dataset.confirmArmed;
  // A cancelled removal does not keep its extra choice.
  for (const box of armed.form.querySelectorAll(".confirm-option input")) {
    box.checked = false;
  }
  if (armed.placeholder?.isConnected) {
    armed.placeholder.replaceWith(armed.form);
  }
};
const focusConfirmReturn = (armed) => {
  if (armed.returnFocus instanceof HTMLElement) {
    armed.returnFocus.focus();
  } else if (armed.submitter instanceof HTMLElement) {
    armed.submitter.focus();
  }
};
const restoreArmed = (armed) => {
  restoreConfirmForm(armed);
  focusConfirmReturn(armed);
};
const openConfirmDialog = (dialog) => {
  if (typeof dialog.showModal === "function") {
    dialog.showModal();
  } else {
    dialog.setAttribute("open", "");
  }
};

labelTables();

/* Bulk monitor selection ----------------------------------------------- */

for (const form of document.querySelectorAll('form[action$="/monitor"], form[data-bulk]')) {
  // The elements of a form include boxes elsewhere that name it.
  const checkboxes = [...form.elements].filter((box) => box.name === "ids" && !box.disabled);
  const countNode = form.querySelector(".selection-count");
  // The list shows these both in its bar and in the fold that phones see.
  const list = form.closest(".bulk-list") ?? form;
  const selectAll = [...list.querySelectorAll("[data-select-all]")];
  const selectNone = [...list.querySelectorAll("[data-select-none]")];
  // Widens a whole-page selection to every row the filter matches; the server
  // works those out, so only the choice is sent.
  const matchLine = form.querySelector("[data-matching]");
  const matchAll = form.querySelector("[data-match-all]");
  const matchOffer = form.querySelector("[data-select-matching]");
  const searchLimit = form.querySelector("[data-search-limit]");
  const refresh = () => {
    let checked = 0;
    for (const box of checkboxes) {
      if (box.checked) checked += 1;
    }
    const everyRow = checkboxes.length > 0 && checked === checkboxes.length;
    // The enabled field is the choice itself.
    const matching = matchAll?.disabled === false && everyRow;
    const count = matching ? Number(matchOffer.dataset.selectMatching) : checked;
    if (countNode) {
      countNode.textContent = `${String(count)} selected`;
    }
    if (matchAll) {
      matchAll.disabled = !matching;
    }
    if (matchOffer) {
      matchOffer.hidden = !everyRow;
      matchOffer.setAttribute("aria-pressed", String(matching));
    }
    if (searchLimit) {
      searchLimit.hidden = count <= Number(searchLimit.dataset.searchLimit);
    }
    if (matchLine) {
      matchLine.hidden = matchOffer.hidden;
    }
    for (const button of form.querySelectorAll('button[name="monitor"], button[data-bulk-action]')) {
      button.disabled = checked === 0;
    }
    for (const button of selectAll) {
      button.toggleAttribute("aria-pressed", String(checkboxes.length === checked && checkboxes.length > 0));
    }
    for (const button of selectNone) {
      button.toggleAttribute("aria-pressed", String(checked === 0));
    }
  };

  for (const box of checkboxes) {
    box.addEventListener("change", refresh);
  }
  // A group heading selects its own rows; the button does nothing without this.
  for (const button of document.querySelectorAll("[data-select-group]")) {
    const { selectGroup } = button.dataset;
    const group = checkboxes.filter((box) => box.dataset.group === selectGroup);
    if (group.length === 0) continue;
    button.hidden = false;
    button.addEventListener("click", () => {
      for (const box of group) {
        box.checked = true;
      }
      refresh();
    });
  }
  const selectEvery = (buttons, checked) => {
    for (const button of buttons) {
      button.addEventListener("click", () => {
        for (const box of checkboxes) {
          box.checked = checked;
        }
        refresh();
      });
    }
  };
  selectEvery(selectAll, true);
  selectEvery(selectNone, false);
  // Choosing the page, or nothing, starts over.
  for (const button of [...selectAll, ...selectNone]) {
    button.addEventListener("click", () => {
      if (matchAll) {
        matchAll.disabled = true;
        refresh();
      }
    });
  }
  matchOffer?.addEventListener("click", () => {
    matchAll.disabled = !matchAll.disabled;
    refresh();
  });
  refresh();
}

/* A file holds no episode only while none is ticked ----------------------- */

for (const button of document.querySelectorAll("[data-link-none]")) {
  const { form } = button;
  const hint = form.querySelector("#link-none-hint");
  const refresh = () => {
    button.disabled = form.querySelector('input[name="episode"]:checked') !== null;
    if (hint) hint.hidden = !button.disabled;
  };
  form.addEventListener("change", refresh);
  globalThis.addEventListener("pageshow", refresh);
  refresh();
}

/* Queue bulk selection restore -------------------------------------------
   The poll writes `cevarr:queue:selection` before a row-set reload.
   Restore it here, before the bulk Apply guard below evaluates, so the
   guard reflects the restored selection (Apply enabled when > 0).
   Read-once: the key is always removed; ids for rows that left are
   silently dropped. Focus/scroll are intentionally not restored. */
{
  const rawSelection = sessionStorage.getItem("cevarr:queue:selection");
  if (rawSelection) {
    sessionStorage.removeItem("cevarr:queue:selection");
    let savedIds;
    try {
      savedIds = JSON.parse(rawSelection);
    } catch {
      savedIds = null;
    }
    if (Array.isArray(savedIds)) {
      const restoredIds = new Set(savedIds.map(String));
      for (const box of document.querySelectorAll('input[name="ids"][form="queue-bulk"]')) {
        if (restoredIds.has(box.value)) {
          box.checked = true;
        }
      }
    }
  }
}

/* Scroll restore across the poll row-set reload ---------------------------
   The poll writes `cevarr:queue:scroll` before a row-set reload.
   Restore it here, once, so the user's place on a long queue survives.
   Key is always removed; missing/invalid values are silently ignored. */
{
  const rawScroll = sessionStorage.getItem("cevarr:queue:scroll");
  if (rawScroll) {
    sessionStorage.removeItem("cevarr:queue:scroll");
    let scroll;
    try {
      scroll = JSON.parse(rawScroll);
    } catch {
      scroll = null;
    }
    if (scroll && typeof scroll.x === "number" && typeof scroll.y === "number") {
      window.scrollTo(scroll.x, scroll.y);
    }
  }
}

/* Help filter ----------------------------------------------------------- */

for (const field of document.querySelectorAll("[data-help-filter]")) {
  const input = field.querySelector("input");
  const sections = [...document.querySelectorAll(".help__section")];
  const none = document.querySelector("[data-help-none]");
  field.hidden = false;
  const narrow = () => {
    const wanted = input.value.trim().toLowerCase();
    for (const section of sections) {
      section.hidden = !section.textContent.toLowerCase().includes(wanted);
      // A link to a hidden section would lead nowhere.
      const entry = document.querySelector(`[data-help-entry="${section.id}"]`);
      entry.hidden = section.hidden;
    }
    none.hidden = !sections.every((section) => section.hidden);
  };
  input.addEventListener("input", narrow);
  // The browser may bring the field back filled in.
  narrow();
}

/* Queue bulk select-all + Apply guard ---------------------------------- */

for (const form of document.querySelectorAll("#queue-bulk")) {
  const selectAll = document.querySelector('input[name="select-all"][form="queue-bulk"]');
  const boxes = document.querySelectorAll('input[name="ids"][form="queue-bulk"]');
  const action = form.querySelector('select[name="action"]');
  const submit = form.querySelector('button[type="submit"]') || form.querySelector('input[type="submit"]');

  const refreshBulk = () => {
    let checked = 0;
    for (const box of boxes) {
      if (box.checked) checked += 1;
    }
    if (submit) {
      submit.disabled = checked === 0 || !action || action.value === "";
    }
    if (selectAll) {
      selectAll.indeterminate = checked > 0 && checked < boxes.length;
    }
  };

  selectAll?.addEventListener("change", () => {
    for (const box of boxes) {
      box.checked = selectAll.checked;
    }
    refreshBulk();
  });
  for (const box of boxes) {
    box.addEventListener("change", refreshBulk);
  }
  action?.addEventListener("change", refreshBulk);
  refreshBulk();
}

/* Flash ---------------------------------------------------------------- */

// Autofocus is left out when the address points to a row, and going there drops
// any focus taken before it.
addEventListener("load", () => {
  const flash = document.querySelector("[data-flash]");
  if (flash && document.activeElement === document.body) {
    flash.focus({ preventScroll: true });
  }
  // A long message is taller than the room kept above the row.
  const failed = location.hash === "#failed-release" && document.querySelector("#failed-release");
  if (flash && failed) {
    const covered = flash.getBoundingClientRect().bottom - failed.getBoundingClientRect().top;
    if (covered > 0) {
      scrollBy({ top: -covered - 8, behavior: "instant" });
    }
  }
});

for (const dismiss of document.querySelectorAll("[data-flash-dismiss]")) {
  dismiss.addEventListener("click", () => {
    dismiss.closest("[data-flash]")?.remove();
  });
}

/* A linked row inside a closed disclosure ------------------------------- */

const revealTarget = () => {
  const target = document.querySelector(":target");
  let fold = target?.closest("details:not([open])");
  if (!fold) {
    return;
  }
  for (; fold; fold = fold.parentElement.closest("details:not([open])")) {
    fold.open = true;
  }
  target.scrollIntoView();
};
globalThis.addEventListener("hashchange", revealTarget);
revealTarget();

/* Table details disclosure --------------------------------------------- */

for (const toggle of document.querySelectorAll("[data-details-toggle]")) {
  const table =
    toggle.closest(".table-wrap")?.querySelector("table.table") ??
    document.querySelector(`#${toggle.getAttribute("aria-controls")}`);
  if (!table) {
    continue;
  }
  toggle.addEventListener("click", () => {
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    toggle.setAttribute("aria-expanded", String(!expanded));
    toggle.textContent = expanded ? "Show details" : "Hide details";
    table.classList.toggle("table--details", !expanded);
  });
}

/* Scrollable tables ---------------------------------------------------- */

// A table wrapper joins the tab order only while it has something to scroll to.
const scrollObserver = new ResizeObserver((entries) => {
  for (const { target } of entries) {
    const wrap = target.closest(".table-wrap");
    if (wrap.scrollWidth > wrap.clientWidth) {
      wrap.tabIndex = 0;
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", "Table, scrolls sideways");
    } else {
      wrap.removeAttribute("tabindex");
      wrap.removeAttribute("role");
      wrap.removeAttribute("aria-label");
    }
    // What takes focus scrolls clear of a column pinned to the right edge.
    const last = wrap.querySelector("table th:last-child");
    wrap.style.scrollPaddingInlineEnd =
      last && getComputedStyle(last).position === "sticky" ? `${last.offsetWidth}px` : "";
  }
});

for (const element of document.querySelectorAll(".table-wrap, .table-wrap > table")) {
  scrollObserver.observe(element);
}

/* Busy state for POST forms -------------------------------------------- */

const formSubmitButtons = (form) => form.querySelectorAll('button[type="submit"], input[type="submit"]');

const clearBusy = (form) => {
  delete form.dataset.busy;
  form.removeAttribute("aria-busy");
  for (const button of formSubmitButtons(form)) {
    button.removeAttribute("aria-disabled");
    button.classList.remove("is-busy");
    if (Object.hasOwn(button.dataset, "busyLabel")) {
      button.textContent = button.dataset.busyLabel;
      delete button.dataset.busyLabel;
    }
  }
  for (const status of form.querySelectorAll("[data-busy-status]")) {
    status.remove();
  }
};

document.addEventListener("submit", (event) => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) {
    return;
  }
  if (event.defaultPrevented) {
    return;
  }
  if ((form.getAttribute("method") ?? "").toLowerCase() !== "post") {
    return;
  }
  if (form.dataset.busy === "true") {
    event.preventDefault();
    return;
  }

  form.dataset.busy = "true";
  form.setAttribute("aria-busy", "true");

  const fallback = form.querySelector('button[type="submit"], input[type="submit"]');
  const submitter = event.submitter instanceof HTMLElement ? event.submitter : fallback;
  for (const button of formSubmitButtons(form)) {
    button.setAttribute("aria-disabled", "true");
    button.classList.add("is-busy");
  }

  if (submitter instanceof HTMLButtonElement && submitter.textContent.trim() !== "") {
    submitter.dataset.busyLabel = submitter.textContent;
    submitter.textContent = "Working…";
  }

  const status = document.createElement("span");
  status.className = "visually-hidden";
  status.setAttribute("role", "status");
  status.dataset.busyStatus = "";
  status.textContent = "Working…";
  form.append(status);
});

// The list buttons of an ordered list change it in place. The server answers with
// the whole form, of which only the list is taken, so typed values stay.
(() => {
  const form = document.querySelector("[data-order-form]");
  if (!(form instanceof HTMLFormElement)) {
    return;
  }
  let waiting = false;
  let native = false;
  const change = async (button) => {
    waiting = true;
    try {
      const body = new URLSearchParams(new FormData(form));
      body.set("move", button.value);
      const response = await fetch(form.action, { method: "POST", body });
      const next = new DOMParser().parseFromString(await response.text(), "text/html");
      const list = next.querySelector("[data-order]");
      if (!response.ok || !list) {
        throw new Error("The list did not come back");
      }
      // Adding several qualities in a row keeps their part open.
      const more = list.querySelector(".order__more");
      if (more && form.querySelector("[data-order] .order__more")?.open) {
        more.open = true;
      }
      form.querySelector("[data-order]").replaceWith(list);
      list.querySelector("[autofocus]")?.focus();
      form.querySelector("[data-order-status]").textContent =
        next.querySelector("[data-order-status]")?.textContent.trim() ?? "";
    } catch {
      // Without the answer, send the form as a browser does without scripts.
      native = true;
      form.requestSubmit(button);
    } finally {
      waiting = false;
    }
  };
  // The cutoff line and what happens below it follow the cutoff and the delays.
  const showCutoff = () => {
    const list = form.querySelector("[data-order]");
    const rows = [...list.querySelectorAll(".order__row")];
    const chosen = form.querySelector("[name=cutoff]:checked")?.value;
    const at = rows.findIndex((row) => row.querySelector("[name=quality]").value === chosen);
    for (const [index, row] of rows.entries()) {
      const own = Math.trunc(Number(row.querySelector("[name=qualityDelay]").value));
      const minutes = own > 0 ? own : Number(list.dataset.globalDelay);
      const note = row.querySelector("[data-below]");
      note.hidden = at === -1 || index <= at;
      note.textContent =
        minutes > 0 ? list.dataset.belowWait.replace("{n}", () => String(minutes)) : list.dataset.belowNow;
      row.querySelector("[data-line]").hidden = index !== at;
    }
  };
  form.addEventListener("input", showCutoff);
  form.addEventListener("change", showCutoff);
  form.addEventListener("submit", (event) => {
    const button = event.submitter;
    if (native || !(button instanceof HTMLButtonElement) || button.name !== "move") {
      return;
    }
    event.preventDefault();
    if (!waiting && button.getAttribute("aria-disabled") !== "true") {
      change(button);
    }
  });
})();

// Leaving the profile editor with unsaved changes asks first. This comes after the
// list buttons, which keep the page by preventing their own submit.
(() => {
  const form = document.querySelector("[data-order-form]");
  if (!(form instanceof HTMLFormElement)) {
    return;
  }
  const values = () => new URLSearchParams(new FormData(form)).toString();
  const stored = values();
  let sending = false;
  form.addEventListener("submit", (event) => {
    sending = !event.defaultPrevented;
  });
  globalThis.addEventListener("pageshow", () => {
    sending = false;
  });
  globalThis.addEventListener("beforeunload", (event) => {
    if (!sending && (Object.hasOwn(form.dataset, "unsaved") || values() !== stored)) {
      event.preventDefault();
    }
  });
})();

globalThis.addEventListener("pageshow", () => {
  for (const form of document.querySelectorAll("form[data-busy]")) {
    clearBusy(form);
  }
});

(() => {
  const root = document.documentElement;

  /* Queue arrival/departure announcement across a reload ------------------
     The poll writes `cevarr:queue:changes` to sessionStorage before a
     row-set reload (see poll block below). Read it once here so a
     screen-reader user hears arrivals/departures even though the reload
     would otherwise lose a live-announcement utterance. The flag is
     always cleared; it is only announced when a queue announcer exists,
     so non-queue pages clear it silently and never announce out of
     context. */
  (() => {
    const raw = sessionStorage.getItem("cevarr:queue:changes");
    if (!raw) {
      return;
    }
    sessionStorage.removeItem("cevarr:queue:changes");
    let changes;
    try {
      changes = JSON.parse(raw);
    } catch {
      changes = null;
    }
    if (!changes || !Array.isArray(changes.added) || !Array.isArray(changes.removed)) {
      return;
    }
    const announcer = document.querySelector("[data-queue-announcer]");
    if (!announcer) {
      return;
    }
    const added = changes.added.length;
    const removed = changes.removed.length;
    let text;
    if (added && removed) {
      text = `${String(added)} added, ${String(removed)} left.`;
    } else if (added) {
      text = `${String(added)} item${added === 1 ? "" : "s"} added to the queue.`;
    } else if (removed) {
      text = `${String(removed)} item${removed === 1 ? "" : "s"} left the queue.`;
    }
    if (text) {
      announcer.textContent = text;
    }
  })();

  /* Theme ------------------------------------------------------------- */

  const themeMeta = document.querySelector('meta[name="theme-color"]');

  const applyTheme = (theme) => {
    root.dataset.colorScheme = theme;
    try {
      localStorage.setItem("cevarr-theme", theme);
    } catch {
      /* storage can be unavailable in private contexts */
    }
    if (themeMeta) {
      themeMeta.setAttribute("content", theme === "light" ? "#f2efe6" : "#0d0f0e");
    }
  };

  const themeToggles = document.querySelectorAll("[data-theme-toggle]");

  const syncThemeToggle = () => {
    const light = root.dataset.colorScheme === "light";
    for (const toggle of themeToggles) {
      // A toggle with visible text keeps that as its name.
      if (toggle.hasAttribute("aria-label")) {
        toggle.setAttribute("aria-label", light ? "Switch to dark theme" : "Switch to light theme");
        toggle.setAttribute("aria-pressed", String(light));
      }
    }
  };

  for (const themeToggle of themeToggles) {
    themeToggle.addEventListener("click", () => {
      applyTheme(root.dataset.colorScheme === "light" ? "dark" : "light");
      syncThemeToggle();
    });
  }
  syncThemeToggle();

  /* Off-canvas navigation ---------------------------------------------- */

  // One in the top bar, one in the bar at the bottom of a phone.
  const navToggles = [...document.querySelectorAll("[data-nav-toggle]")];
  const shell = document.querySelector(".shell");
  if (navToggles.length > 0 && shell) {
    const navBackdrop = document.querySelector("[data-nav-backdrop]");
    const desktop = globalThis.matchMedia("(min-width: 900px)");
    const drawer = document.querySelector("#site-nav");
    const behindDrawer = document.querySelectorAll(".skip-link, #content, .topbar > :not([data-nav-toggle])");
    const navOpen = () => shell.dataset.navOpen === "true";
    const drawerControls = () =>
      [...(drawer?.querySelectorAll("a[href], button:not(:disabled)") ?? [])].filter((control) =>
        control.checkVisibility({ visibilityProperty: true }),
      );
    const setNavOpen = (open, restoreFocus = false) => {
      shell.dataset.navOpen = open ? "true" : "false";
      for (const toggle of navToggles) {
        toggle.setAttribute("aria-expanded", String(open));
        if (toggle.hasAttribute("aria-label")) {
          toggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
        }
      }
      document.body.classList.toggle("shell-nav-open", open);
      for (const element of behindDrawer) {
        element.inert = open && !desktop.matches;
      }
      if (open) {
        drawerControls()[0]?.focus();
      } else if (restoreFocus) {
        navToggles.find((toggle) => toggle.checkVisibility())?.focus();
      }
    };

    for (const toggle of navToggles) {
      toggle.addEventListener("click", () => {
        setNavOpen(!navOpen(), true);
      });
    }
    navBackdrop?.addEventListener("click", () => {
      setNavOpen(false, true);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && navOpen()) {
        setNavOpen(false, true);
      }
    });
    // Tab wraps from one end of the open drawer to the other.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Tab" || !navOpen() || desktop.matches) {
        return;
      }
      const controls = drawerControls();
      const edge = event.shiftKey ? controls.at(0) : controls.at(-1);
      if (drawer?.contains(document.activeElement) && document.activeElement !== edge) {
        return;
      }
      event.preventDefault();
      (event.shiftKey ? controls.at(-1) : controls.at(0))?.focus();
    });
    desktop.addEventListener("change", (event) => {
      if (event.matches) {
        setNavOpen(false);
      }
    });
    setNavOpen(false);
  }

  /* Short search placeholder where the field is narrow ----------------- */

  const globalSearch = document.querySelector("#global-search");
  if (globalSearch) {
    const narrow = globalThis.matchMedia("(max-width: 760px)");
    const wide = globalSearch.placeholder;
    const fit = () => {
      const roomy = shortcutsOn() ? wide : wide.replace(/ \(.\)$/u, "");
      globalSearch.placeholder = narrow.matches ? "Search" : roomy;
    };
    narrow.addEventListener("change", fit);
    document.addEventListener("cevarr:shortcuts", fit);
    fit();
  }

  /* Combobox search ---------------------------------------------------- */

  const searchForm = document.querySelector("[data-search-form]");
  if (searchForm) {
    const searchInput = searchForm.querySelector("[data-search-input]");
    const searchPanel = searchForm.querySelector("[data-search-results]");
    let searchTimer = null;
    let searchAbort = null;
    let searchItems = [];
    let activeIndex = -1;

    const closeSearch = () => {
      if (!searchPanel || !searchInput) {
        return;
      }
      searchPanel.hidden = true;
      searchPanel.innerHTML = "";
      searchInput.setAttribute("aria-expanded", "false");
      searchInput.removeAttribute("aria-activedescendant");
      searchItems = [];
      activeIndex = -1;
    };

    const setActive = (index) => {
      if (searchItems.length === 0) {
        return;
      }
      activeIndex = (index + searchItems.length) % searchItems.length;
      for (const [itemIndex, item] of searchItems.entries()) {
        const selected = itemIndex === activeIndex;
        item.setAttribute("aria-selected", String(selected));
        if (selected) {
          searchInput.setAttribute("aria-activedescendant", item.id);
          item.scrollIntoView?.({ block: "nearest" });
        }
      }
    };

    const renderSearch = (results, query) => {
      if (!searchPanel || !searchInput) {
        return;
      }
      searchPanel.innerHTML = "";
      searchItems = [];
      activeIndex = -1;
      if (results.length === 0) {
        const empty = document.createElement("p");
        empty.className = "search__empty";
        empty.textContent = `No matches for "${query}".`;
        searchPanel.append(empty);
      } else {
        for (const [index, result] of results.entries()) {
          const link = document.createElement("a");
          link.className = "search__option";
          link.id = `search-option-${String(index)}`;
          link.setAttribute("role", "option");
          link.setAttribute("aria-selected", "false");
          link.href = result.href;
          const title = document.createElement("span");
          title.className = "search__option-title";
          title.textContent = `${result.title}${result.year ? ` (${String(result.year)})` : ""}`;
          const meta = document.createElement("span");
          meta.className = "search__option-meta";
          meta.textContent = result.module;
          link.append(title, meta);
          searchPanel.append(link);
          searchItems.push(link);
        }
      }
      searchPanel.hidden = false;
      searchInput.setAttribute("aria-expanded", "true");
    };

    const runSearch = async (query) => {
      searchAbort?.abort();
      searchAbort = new AbortController();
      try {
        const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`, {
          headers: { accept: "application/json" },
          signal: searchAbort.signal,
        });
        if (!response.ok) {
          throw new Error("search failed");
        }
        const payload = await response.json();
        if (searchInput.value.trim().length < 2) {
          closeSearch();
          return;
        }
        renderSearch(payload.results || [], query);
      } catch (error) {
        if (error?.name === "AbortError") {
          return;
        }
        closeSearch();
      }
    };

    searchInput.addEventListener("input", () => {
      const query = searchInput.value.trim();
      clearTimeout(searchTimer);
      if (query.length < 2) {
        closeSearch();
        return;
      }
      searchTimer = setTimeout(() => {
        runSearch(query);
      }, 180);
    });

    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown") {
        if (searchPanel.hidden) {
          return;
        }
        event.preventDefault();
        setActive(activeIndex + 1);
      } else if (event.key === "ArrowUp") {
        if (searchPanel.hidden) {
          return;
        }
        event.preventDefault();
        setActive(activeIndex - 1);
      } else if (event.key === "Enter") {
        if (!searchPanel.hidden && activeIndex >= 0 && searchItems[activeIndex]) {
          event.preventDefault();
          globalThis.location.assign(searchItems[activeIndex].href);
        }
      } else if (event.key === "Escape") {
        closeSearch();
      }
    });

    document.addEventListener("click", (event) => {
      if (!searchForm.contains(event.target)) {
        closeSearch();
      }
    });

    searchForm.addEventListener("submit", () => {
      closeSearch();
    });

    searchInput.addEventListener("focus", () => {
      if (searchInput.value.trim().length >= 2 && searchItems.length > 0) {
        searchPanel.hidden = false;
        searchInput.setAttribute("aria-expanded", "true");
      }
    });
  }

  /* Table sorting (search results) -------------------------------------- */

  const sortTables = document.querySelectorAll("table.table");
  for (const table of sortTables) {
    const sortButtons = table.querySelectorAll("[data-sort-key]");
    if (sortButtons.length === 0) {
      continue;
    }
    const tbody = table.tBodies.item(0);
    if (!tbody) {
      continue;
    }
    let sortStatus = null;
    const getSortStatus = () => {
      if (sortStatus?.isConnected) {
        return { el: sortStatus, isNew: false };
      }
      const existing = table.parentElement?.querySelector("[data-sort-status]");
      if (existing) {
        sortStatus = existing;
        return { el: existing, isNew: false };
      }
      sortStatus = document.createElement("span");
      sortStatus.className = "visually-hidden";
      sortStatus.setAttribute("role", "status");
      sortStatus.setAttribute("aria-live", "polite");
      sortStatus.dataset.sortStatus = "";
      table.before(sortStatus);
      return { el: sortStatus, isNew: true };
    };
    const originalRows = Array.from(tbody.rows);
    const arrowText = { ascending: "↑", descending: "↓", none: "↕" };
    const markHeaders = (active, state) => {
      for (const button of sortButtons) {
        const current = button === active ? state : "none";
        button.closest("th")?.setAttribute("aria-sort", current);
        const arrow = button.querySelector(".sort-arrow");
        if (arrow) {
          arrow.textContent = arrowText[current];
        }
      }
    };
    const announce = (text) => {
      const { el: announcer, isNew } = getSortStatus();
      if (isNew) {
        queueMicrotask(() => {
          announcer.textContent = text;
        });
      } else {
        announcer.textContent = text;
      }
    };
    const sorter = {
      onSort: null,
      sort(key, direction) {
        const button = [...sortButtons].find((entry) => entry.dataset.sortKey === key);
        if (!button) {
          return false;
        }
        const descending = direction === "desc";
        markHeaders(button, descending ? "descending" : "ascending");
        const { cellIndex } = button.closest("th");
        const rawValue = (row) => {
          const cell = row.cells.item(cellIndex);
          const tagged = cell?.matches("[data-sort-value]") ? cell : cell?.querySelector("[data-sort-value]");
          return (tagged ? tagged.dataset.sortValue : cell?.textContent) || "";
        };
        const options = { descending, text: button.dataset.sortType === "text" };
        const rows = Array.from(tbody.rows);
        rows.sort((a, b) => compareSortValues(rawValue(a), rawValue(b), options));
        tbody.append(...rows);
        const rawLabel = (button.textContent || "")
          .replaceAll(/[↑↓↕]/gu, "")
          .trim()
          .replaceAll(/\s+/gu, " ");
        const label = rawLabel || key.charAt(0).toUpperCase() + key.slice(1);
        announce(
          `Sorted by ${label}, ${descending ? "descending" : "ascending"}. ${rows.filter((row) => !row.hidden).length} rows.`,
        );
        return true;
      },
      reset() {
        markHeaders(null, "none");
        tbody.append(...originalRows.filter((row) => row.isConnected));
      },
    };
    tableSorters.set(table, sorter);
    for (const button of sortButtons) {
      button.addEventListener("click", () => {
        const currentSort = button.closest("th")?.getAttribute("aria-sort") || "none";
        const isText = button.dataset.sortType === "text";
        // Text starts at A, numbers start at the highest.
        const ascending = isText ? currentSort !== "ascending" : currentSort === "descending";
        const key = button.dataset.sortKey || "";
        const direction = ascending ? "asc" : "desc";
        sorter.sort(key, direction);
        sorter.onSort?.(key, direction);
      });
    }
  }

  /* Release tools (search results) ------------------------------------- */

  for (const tools of document.querySelectorAll("[data-release-tools]")) {
    const table = document.querySelector(`#${tools.dataset.releaseTools}`);
    const tbody = table?.tBodies.item(0);
    if (!tbody) {
      continue;
    }
    const chips = [...tools.querySelectorAll("[data-language]")];
    const text = tools.querySelector("[data-release-text]");
    const sort = tools.querySelector("[data-release-sort]");
    const hideRejected = tools.querySelector("[data-release-hide-rejected]");
    const count = tools.querySelector("[data-release-count]");
    const fold = tools.querySelector("[data-release-options]");
    const lead = tools.querySelector("[data-release-lead]");
    const active = tools.querySelector("[data-release-active]");
    const empty = document.querySelector("[data-release-empty]");
    const sorter = tableSorters.get(table);
    let language = "";

    // The language and title filters stay with this search, for the way back from a grab.
    const address = new URLSearchParams(location.search);
    // The same search shown again from memory names its words differently.
    if (address.has("results")) {
      address.set("query", address.get("results"));
      address.delete("results");
    }
    address.sort();
    const filterKey = `cevarr-release-filter:${location.pathname}?${address.toString()}`;
    // The column sorted by, also one the sort list does not offer.
    let columnSort = "";
    const rememberFilters = () => {
      try {
        const chosen = { language, text: text.value, sort: columnSort };
        sessionStorage.setItem(filterKey, JSON.stringify(chosen));
      } catch {
        /* storage can be unavailable in private contexts */
      }
    };

    // The closed disclosure says what is narrowing or ordering the list.
    const describe = () => {
      const parts = [];
      if (language !== "") {
        const chip = chips.find((one) => one.dataset.language === language);
        parts.push(chip.firstChild.textContent.trim());
      }
      if (text.value.trim() !== "") {
        parts.push(`titles with “${text.value.trim()}”`);
      }
      if (sort.value !== "") {
        parts.push(sort.selectedOptions[0].textContent.trim());
      }
      if (hideRejected.checked) {
        parts.push("rejected hidden");
      }
      lead.textContent = "Filters · ";
      active.textContent = parts.map((part) => ` · ${part}`).join("");
    };
    const apply = () => {
      describe();
      const needle = text.value.trim().toLowerCase();
      const rows = [...tbody.rows];
      let shown = 0;
      let rejectedHidden = 0;
      for (const row of rows) {
        const title = row.dataset.title || "";
        const matches =
          (language === "" || row.dataset.languages.split(" ").includes(language)) &&
          title.toLowerCase().includes(needle);
        const rejected = hideRejected.checked && row.querySelector("[data-rejected]") !== null;
        row.hidden = !matches || rejected;
        if (matches && rejected) {
          rejectedHidden += 1;
        }
        if (!row.hidden) {
          shown += 1;
        }
      }
      count.textContent = `${String(shown)} of ${String(rows.length)} shown${
        rejectedHidden > 0 ? `, ${String(rejectedHidden)} rejected hidden` : ""
      }`;
      empty.hidden = shown > 0;
      table.closest(".table-wrap").hidden = shown === 0;
      rememberFilters();
    };
    const chooseLanguage = (chosen) => {
      language = chosen;
      for (const chip of chips) {
        chip.setAttribute("aria-pressed", String(chip.dataset.language === chosen));
      }
      apply();
    };
    const restoreFilters = () => {
      try {
        const stored = JSON.parse(sessionStorage.getItem(filterKey) ?? "null");
        if (stored) {
          text.value = String(stored.text ?? "");
          if (chips.some((chip) => chip.dataset.language === stored.language)) {
            chooseLanguage(stored.language);
          }
          const [key, direction] = String(stored.sort ?? "").split(":");
          if (key && sorter?.sort(key, direction)) {
            columnSort = stored.sort;
            sort.value = stored.sort;
          }
        }
      } catch {
        /* storage can be unavailable in private contexts */
      }
    };
    const chooseSort = () => {
      const [key, direction] = sort.value.split(":");
      if (!key || !sorter?.sort(key, direction)) {
        sorter?.reset();
      }
      describe();
    };

    for (const chip of chips) {
      chip.addEventListener("click", () => {
        chooseLanguage(chip.dataset.language);
      });
    }
    text.addEventListener("input", apply);
    hideRejected.addEventListener("change", () => {
      writeStored("cevarr-release-hide-rejected", String(hideRejected.checked));
      apply();
    });
    sort.addEventListener("change", () => {
      columnSort = "";
      writeStored("cevarr-release-sort", sort.value);
      chooseSort();
      rememberFilters();
    });
    if (sorter) {
      sorter.onSort = (key, direction) => {
        columnSort = `${key}:${direction}`;
        sort.value = columnSort;
        writeStored("cevarr-release-sort", sort.value);
        describe();
        rememberFilters();
      };
    }
    document.querySelector("[data-release-clear]")?.addEventListener("click", () => {
      text.value = "";
      hideRejected.checked = false;
      writeStored("cevarr-release-hide-rejected", "false");
      chooseLanguage("");
      fold.open = true;
      text.focus();
    });

    const storedSort = readStored("cevarr-release-sort");
    if ([...sort.options].some((option) => option.value === storedSort)) {
      sort.value = storedSort;
      chooseSort();
    }
    hideRejected.checked = readStored("cevarr-release-hide-rejected") === "true";
    tools.querySelector("[data-release-controls]").hidden = false;
    restoreFilters();
    apply();
    // Sorting and filtering move rows after the browser went to the failed one.
    if (location.hash === "#failed-release") {
      document.querySelector("#failed-release")?.scrollIntoView({ block: "center" });
    }
  }

  /* Queue polling ------------------------------------------------------ */

  // Set up with the confirm dialog below; live rows gain new forms.
  let wireConfirm = null;

  const queue = document.querySelector("[data-queue-live]");
  if (queue) {
    const queueUrl = `${queue.dataset.queueUrl || "/api/queue"}${
      queue.dataset.queueFilter === undefined || queue.dataset.queueFilter === "all"
        ? ""
        : `?status=${encodeURIComponent(queue.dataset.queueFilter)}`
    }`;
    const updatedNode = document.querySelector("[data-queue-updated]");
    const pollStateNode = document.querySelector("[data-queue-poll-state]");
    const announcer = document.querySelector("[data-queue-announcer]");
    let polling = false;
    let pollFailed = false;
    let rowSetReloaded = false;

    // Mirrors the server STATUS_FILTERS map (downloads/routes.tsx): chip
    // value -> statuses that filter selects. The /api/queue payload is
    // unfiltered, so the rows this page should show are the payload rows
    // whose status is in the active filter's set. Unknown filter = "all",
    // mirroring normalizeStatusFilter on the server.
    const statusSets = {
      all: ["grabbed", "downloading", "paused", "failed", "completed"],
      active: ["grabbed", "downloading", "paused"],
      downloading: ["grabbed", "downloading"],
      paused: ["paused"],
      failed: ["failed"],
      completed: ["completed"],
    };
    const activeFilter = queue.dataset.queueFilter || "all";
    const visibleStatuses = new Set(statusSets[activeFilter] || statusSets.all);

    const statusSnapshot = () => {
      const snapshot = new Map();
      for (const row of queue.querySelectorAll("[data-download-id]")) {
        const statusCell = row.querySelector('[data-field="status"]');
        const badgeEl = statusCell?.querySelector("[data-badge-status], .badge");
        const previous = badgeEl?.dataset.badgeStatus || badgeEl?.textContent || "";
        const titleLink = row.querySelector('[data-field="title"]');
        snapshot.set(String(row.dataset.downloadId || ""), {
          status: previous.trim().toLowerCase(),
          title: (titleLink?.textContent || "").trim(),
        });
      }
      return snapshot;
    };

    const updateRow = (download) => {
      const row = queue.querySelector(`[data-download-id="${String(download.id)}"]`);
      if (!row) {
        return;
      }
      const status = row.querySelector('[data-field="status"]');
      if (status && download.status) {
        const badgeEl = status.querySelector("[data-badge-status], .badge, span") || status;
        badgeEl.dataset.badgeStatus = String(download.status).toLowerCase();
        badgeEl.className = `badge badge--${queueStatusTone(download.status)}`;
        badgeEl.textContent = download.status;
      }
      const reason = row.querySelector('[data-field="reason"]');
      if (reason && download.status) {
        const failed = download.status === "failed" && download.error && download.error !== "—";
        reason.textContent = failed ? download.error : "";
        reason.hidden = !failed;
      }
      const progress = row.querySelector('[data-field="progress"]');
      if (progress) {
        const value = Math.max(0, Math.min(100, Number(download.progress) || 0));
        progress.setAttribute("aria-valuenow", String(value));
        const bar = progress.querySelector(".progress__bar");
        if (bar) {
          bar.style.width = `${String(value)}%`;
        }
        progress.classList.toggle("progress--stale", download.lastKnown === true);
        const lastKnown = row.querySelector('[data-field="last-known"]');
        if (lastKnown) {
          lastKnown.hidden = download.lastKnown !== true;
        }
        const label = row.querySelector('[data-field="progress-label"]');
        if (label) {
          label.textContent = `${String(value)}%`;
        }
      }
      const detail = row.querySelector('[data-field="detail"]');
      if (detail) {
        detail.hidden = !download.errorDetail;
        detail.querySelector("code").textContent = download.errorDetail || "";
      }
      const error = row.querySelector('[data-field="error"]');
      if (error) {
        error.textContent = download.error || "—";
        error.toggleAttribute("data-empty", error.textContent === "—");
      }
      const attempts = row.querySelector('[data-field="attempts"]');
      if (attempts) {
        attempts.textContent = String(download.attempts);
      }
      const peers = row.querySelector('[data-field="numPeers"]');
      if (peers) {
        peers.textContent =
          download.numPeers === null || download.numPeers === undefined ? "—" : String(download.numPeers);
        peers.dataset.sortValue = download.numPeers ?? "";
      }
      const seeders = row.querySelector('[data-field="numSeeders"]');
      if (seeders) {
        seeders.dataset.sortValue = download.numSeeders ?? "";
        seeders.textContent =
          download.numSeeders === null || download.numSeeders === undefined ? "—" : String(download.numSeeders);
      }
    };

    // Without a chosen column sort, the "All" view keeps failed downloads on top.
    const liftFailed = () => {
      const table = queue.querySelector("#queue-details");
      if (
        activeFilter !== "all" ||
        !table ||
        table.querySelector('[aria-sort="ascending"], [aria-sort="descending"]')
      ) {
        return;
      }
      const rows = [...table.tBodies[0].rows];
      reorderRows(
        table.tBodies[0],
        rows.toSorted((a, b) => isFailedRow(b) - isFailedRow(a)),
      );
    };

    // Which buttons a row offers depends on its status, and the server decides.
    const staleActions = new Set();
    const refreshActions = async () => {
      if (staleActions.size === 0) {
        return;
      }
      try {
        const response = await fetch(`${location.pathname}${location.search}`, {
          headers: { accept: "text/html" },
        });
        if (!response.ok) {
          return;
        }
        const page = new DOMParser().parseFromString(await response.text(), "text/html");
        // A form waiting in the confirm dialog has to go back to its row first.
        if (document.querySelector("[data-confirm-slot] form")) {
          return;
        }
        for (const id of staleActions) {
          const selector = `[data-download-id="${id}"] .table__actions`;
          const cell = queue.querySelector(selector);
          const fresh = page.querySelector(selector);
          if (!cell || !fresh) {
            continue;
          }
          replaceActions(cell, fresh);
          for (const form of cell.querySelectorAll("form[data-confirm]")) {
            wireConfirm?.(form);
          }
          staleActions.delete(id);
        }
      } catch {
        // The next refresh tries again.
      }
    };

    const refreshAges = () => {
      for (const node of queue.querySelectorAll("time[data-since]")) {
        node.textContent = sinceLabel(Date.parse(node.dateTime));
      }
    };

    const updateQueue = async () => {
      if (polling || document.hidden) {
        return;
      }
      polling = true;
      try {
        const response = await fetch(queueUrl, { headers: { accept: "application/json" } });
        if (!response.ok) {
          throw new Error("queue request failed");
        }
        const payload = await response.json();
        const downloads = payload.downloads || [];
        const before = statusSnapshot();
        // Row-set honesty: cell updates alone can't show arrivals, drop
        // departures, or hide a row whose new status left the active
        // filter (e.g. a "Failed"-filtered row now completed still shows
        // as failed). Project the payload onto the statuses this filter
        // shows and compare id-sets with the rendered rows; any mismatch
        // (arrival, departure, filter-inconsistent status) reloads once
        // so the server renders the true row set. The reload is silent:
        // announcing then navigating instantly would lose the utterance,
        // and a delayed/storage-mediated announcement is fragile timing
        // for a rare event — the fresh page state is the honest signal,
        // and new failures become visible on reload even if unannounced.
        const expectedIds = new Set();
        for (const download of downloads) {
          if (visibleStatuses.has(String(download.status || "").toLowerCase())) {
            expectedIds.add(String(download.id));
          }
        }
        const rowSetChanged = expectedIds.size !== before.size || [...expectedIds].some((id) => !before.has(id));
        if (rowSetChanged && !rowSetReloaded) {
          rowSetReloaded = true;
          // Record arrivals/departures so the next page load can announce
          // them once (reload loses a live-announcement utterance).
          const added = [...expectedIds].filter((id) => !before.has(id));
          const removed = [...before.keys()].filter((id) => !expectedIds.has(id));
          if (added.length > 0 || removed.length > 0) {
            sessionStorage.setItem("cevarr:queue:changes", JSON.stringify({ added, removed }));
          }
          // Preserve an in-progress bulk selection across the reload;
          // restored on the next load before the bulk Apply guard runs.
          // Selection is the harm here; scroll is restored separately below.
          const checkedIds = [...queue.querySelectorAll('input[name="ids"]:checked')].map((el) => el.value);
          if (checkedIds.length > 0) {
            sessionStorage.setItem("cevarr:queue:selection", JSON.stringify(checkedIds));
          }
          sessionStorage.setItem("cevarr:queue:scroll", JSON.stringify({ x: window.scrollX, y: window.scrollY }));
          location.reload();
          return;
        }
        const changes = [];
        for (const download of downloads) {
          const previous = before.get(String(download.id));
          const nextStatus = String(download.status || "").toLowerCase();
          if (previous && nextStatus && previous.status !== nextStatus) {
            staleActions.add(String(download.id));
            changes.push({
              title: previous.title || String(download.id),
              from: previous.status,
              to: nextStatus,
            });
          }
          updateRow(download);
        }
        const notice = document.querySelector("[data-client-notice]");
        if (notice && notice.dataset.shown !== payload.clientNotice) {
          notice.dataset.shown = payload.clientNotice;
          notice.innerHTML = payload.clientNotice;
        }
        liftFailed();
        refreshAges();
        const counts = payload.counts || {};
        for (const [key, value] of Object.entries(counts)) {
          const node = document.querySelector(`[data-queue-count="${key}"]`);
          if (node) {
            node.textContent = String(value);
          }
        }
        const allNode = document.querySelector('[data-queue-count="all"]');
        if (allNode) {
          allNode.textContent = String(payload.total);
        }
        const totalNode = document.querySelector("[data-queue-total]");
        if (totalNode) {
          totalNode.textContent = totalNode.textContent.replace(/\d+(?= in the queue)/u, String(payload.total));
        }
        if (updatedNode) {
          const timeZone = updatedNode.dataset.timezone || "UTC";
          const timeText = `Page refreshed ${new Date().toLocaleTimeString("en-GB", { timeZone })}`;
          if (pollStateNode && updatedNode.contains(pollStateNode)) {
            let sibling = updatedNode.firstChild;
            while (sibling) {
              const next = sibling.nextSibling;
              if (sibling !== pollStateNode) {
                sibling.remove();
              }
              sibling = next;
            }
            pollStateNode.before(document.createTextNode(timeText));
          } else {
            updatedNode.textContent = timeText;
          }
        }
        if (pollStateNode) {
          pollStateNode.textContent = "";
        }
        if (announcer) {
          if (pollFailed) {
            pollFailed = false;
            if (changes.length === 0) {
              announcer.textContent = "Queue updates resumed.";
            } else if (changes.length === 1) {
              const [change] = changes;
              announcer.textContent =
                change.to === "failed"
                  ? `Queue updates resumed. 1 download failed: ${change.title}.`
                  : `Queue updates resumed. 1 status change in queue: ${change.title} is now ${change.to}.`;
            } else {
              announcer.textContent = `Queue updates resumed. ${String(changes.length)} status changes in queue.`;
            }
          } else if (changes.length === 1) {
            const [change] = changes;
            announcer.textContent =
              change.to === "failed"
                ? `1 download failed: ${change.title}.`
                : `1 status change in queue: ${change.title} is now ${change.to}.`;
          } else if (changes.length > 1) {
            announcer.textContent = `${String(changes.length)} status changes in queue.`;
          }
        }
        await refreshActions();
      } catch {
        if (pollStateNode) {
          pollStateNode.textContent = " (refresh failed, retrying)";
        }
        if (announcer && !pollFailed) {
          announcer.textContent = "Queue refresh failed. Will retry.";
        }
        pollFailed = true;
      } finally {
        polling = false;
      }
    };

    setInterval(() => {
      updateQueue();
    }, 15_000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        updateQueue();
      }
    });
    updateQueue();
  }

  /* Destructive-action confirmation (honours data-confirm) ------------- */

  const confirmDialog = document.querySelector("[data-confirm-dialog]");
  const confirmText = confirmDialog?.querySelector("#confirm-text");
  const confirmSlot = confirmDialog?.querySelector("[data-confirm-slot]");
  const confirmBody = confirmDialog?.querySelector("[data-confirm-body]");
  const confirmCancel =
    confirmDialog instanceof HTMLDialogElement ? confirmDialog.querySelector("[data-confirm-cancel]") : null;

  if (confirmDialog instanceof HTMLDialogElement && confirmText && confirmSlot) {
    let armedForm = null;
    let armedSubmitter = null;
    let armedPlaceholder = null;
    let armedReturnValue = null;
    let armedProxy = null;

    const takeArmed = () => {
      const armed = {
        form: armedForm,
        placeholder: armedPlaceholder,
        submitter: armedSubmitter,
        returnFocus: armedReturnValue,
        proxy: armedProxy,
      };
      armedForm = null;
      armedSubmitter = null;
      armedPlaceholder = null;
      armedReturnValue = null;
      armedProxy = null;
      return armed;
    };
    const closeDialogIfOpen = () => {
      if (confirmDialog.open || confirmDialog.hasAttribute("open")) {
        confirmDialog.close();
      }
    };

    const closeConfirm = (submit = false) => {
      if (!armedForm) {
        return;
      }
      const armed = takeArmed();
      if (submit) {
        armed.form.dataset.confirmed = "";
        delete armed.form.dataset.confirmArmed;
        closeDialogIfOpen();
        armed.proxy?.remove();
        armed.form.requestSubmit(armed.submitter instanceof HTMLElement ? armed.submitter : undefined);
        // A page brought back by the Back button asks again.
        delete armed.form.dataset.confirmed;
        return;
      }
      restoreConfirmForm(armed);
      closeDialogIfOpen();
      focusConfirmReturn(armed);
    };

    confirmCancel?.addEventListener("click", () => {
      closeConfirm(false);
    });
    confirmDialog.addEventListener("keydown", (event) => {
      // Enter on a checkbox would otherwise confirm.
      if (event.key === "Enter" && event.target.type === "checkbox") {
        event.preventDefault();
        return;
      }
      if (event.key !== "Escape" || !armedForm) {
        return;
      }
      event.preventDefault();
      closeConfirm(false);
    });
    confirmDialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeConfirm(false);
    });
    confirmDialog.addEventListener("close", () => {
      if (!armedForm) {
        return;
      }
      restoreArmed(takeArmed());
    });
    confirmDialog.addEventListener("click", (event) => {
      if (event.target === confirmDialog) {
        closeConfirm(false);
      }
    });

    // The release in question and what happens to it, each on its own line.
    const showConfirmDetail = (form) => {
      const release = form.dataset.confirmRelease;
      // Where the action is chosen in a list, the choice says what it does.
      const choice = form.querySelector('select[name="action"]')?.selectedOptions[0];
      const lines = (choice?.dataset.confirmDetail ?? form.dataset.confirmDetail)?.split("\n") ?? [];
      if (confirmBody) {
        // A bulk action names what the checked rows are for, unless it goes past
        // the page, where the question's number is all that holds.
        const past = form.querySelector("[data-match-all]:not(:disabled)") !== null;
        const chosen = past
          ? []
          : [...document.querySelectorAll(`input[form="${form.id}"][data-subject]:checked`)].map(
              (box) => box.dataset.subject,
            );
        const rest = chosen.length - 5;
        const parts = [
          ...(form.dataset.confirmSubject ? [[form.dataset.confirmSubject, "confirm__subject"]] : []),
          ...(form.id ? chosen.slice(0, 5).map((name) => [name, "confirm__subject"]) : []),
          ...(form.id && rest > 0 ? [[`and ${String(rest)} more`, "confirm__line"]] : []),
          ...(release ? [[release, "release-name"]] : []),
          ...lines.map((line) => [line, "confirm__line"]),
        ];
        confirmBody.replaceChildren(
          ...parts.map(([textContent, className]) =>
            Object.assign(document.createElement("p"), { className, textContent }),
          ),
        );
        confirmBody.hidden = confirmBody.childElementCount === 0;
        confirmText.classList.toggle("confirm__text--heading", !confirmBody.hidden);
      }
    };

    const moveIntoDialog = (form) => {
      const placeholder = document.createComment("confirm-dialog-slot");
      form.before(placeholder);
      confirmSlot.replaceChildren(form);
      armedPlaceholder = placeholder;
    };

    // Where the action is chosen in a list, the confirming button names it.
    const offerSubmit = (form, submitter) => {
      const choice = form.querySelector('select[name="action"]');
      const proxy = Object.assign(document.createElement("button"), {
        type: "button",
        className: submitter.className,
        textContent:
          submitter.dataset.confirmLabel ?? (choice?.value ? choice.selectedOptions[0] : submitter).textContent.trim(),
      });
      proxy.addEventListener("click", () => {
        closeConfirm(true);
      });
      confirmSlot.replaceChildren(proxy);
      armedProxy = proxy;
    };

    const armForm = (form, message, event) => {
      if (Object.hasOwn(form.dataset, "confirmed")) {
        return;
      }
      if (armedForm === form) {
        form.dataset.confirmed = "";
        takeArmed();
        return;
      }
      event.preventDefault();
      if (armedForm) {
        return;
      }
      const submitter =
        event.submitter instanceof HTMLElement ? event.submitter : form.querySelector('[type="submit"]');
      if (!(submitter instanceof HTMLElement)) {
        return;
      }
      confirmText.textContent = confirmQuestion(form, message);
      showConfirmDetail(form);
      // A list's action bar stays where it is, whatever it holds.
      if (Object.hasOwn(submitter.dataset, "confirmMatching") || hasVisibleFields(form)) {
        offerSubmit(form, submitter);
      } else {
        moveIntoDialog(form);
      }
      armedForm = form;
      armedSubmitter = submitter;
      armedReturnValue = submitter;
      form.dataset.confirmArmed = "";
      openConfirmDialog(confirmDialog);
      if (confirmCancel instanceof HTMLElement) {
        confirmCancel.focus();
      }
    };

    wireConfirm = (form) => {
      if (!(form instanceof HTMLFormElement)) {
        return;
      }
      const message = form.dataset.confirm;
      if (!message) {
        return;
      }
      form.addEventListener("submit", (event) => {
        armForm(form, message, event);
      });
    };
    for (const form of document.querySelectorAll("form[data-confirm]")) {
      wireConfirm(form);
    }
    // Changing more than the page shows asks first, naming the number.
    for (const form of new Set(
      [...document.querySelectorAll("[data-confirm-matching]")].map((button) => button.form),
    )) {
      form.addEventListener("submit", (event) => {
        const question = event.submitter?.dataset.confirmMatching;
        if (question && form.querySelector("[data-match-all]:not(:disabled)")) {
          armForm(form, question, event);
        }
      });
    }
  }

  /* Keyboard shortcuts ----------------------------------------------------- */

  const shortcutsDialog = document.querySelector("[data-shortcuts-dialog]");
  const shortcutsTrigger = document.querySelector("[data-shortcuts-open]");

  const openShortcuts = () => {
    if (!(shortcutsDialog instanceof HTMLElement) || shortcutsDialog.hasAttribute("open")) {
      return;
    }
    if (typeof shortcutsDialog.showModal === "function") {
      shortcutsDialog.showModal();
      return;
    }
    shortcutsDialog.setAttribute("open", "");
  };

  if (shortcutsTrigger instanceof HTMLElement) {
    shortcutsTrigger.addEventListener("click", openShortcuts);
  }

  const shortcutsSwitch = document.querySelector("[data-shortcuts-switch]");
  // Without storage the choice lasts until the page is left.
  let shortcutsActive = shortcutsOn();
  if (shortcutsSwitch instanceof HTMLInputElement) {
    shortcutsSwitch.checked = shortcutsActive;
    shortcutsSwitch.addEventListener("change", () => {
      shortcutsActive = shortcutsSwitch.checked;
      writeStored(SHORTCUTS_KEY, shortcutsActive ? "on" : "off");
      document.dispatchEvent(new Event("cevarr:shortcuts"));
    });
  }
  // Another tab may have changed it.
  globalThis.addEventListener("storage", (event) => {
    if (event.key === SHORTCUTS_KEY || event.key === null) {
      shortcutsActive = shortcutsOn();
      if (shortcutsSwitch instanceof HTMLInputElement) {
        shortcutsSwitch.checked = shortcutsActive;
      }
      document.dispatchEvent(new Event("cevarr:shortcuts"));
    }
  });

  document.addEventListener("keydown", (event) => {
    // Pages without the list, such as those of members, have none of the shortcuts.
    if (!shortcutsActive || !(shortcutsDialog instanceof HTMLElement)) {
      return;
    }
    if (shortcutsDialog.hasAttribute("open")) {
      return;
    }
    if (
      (confirmDialog instanceof HTMLDialogElement && (confirmDialog.open || confirmDialog.hasAttribute("open"))) ||
      document.querySelector("[data-confirm-armed]")
    ) {
      return;
    }
    if (event.ctrlKey || event.altKey || event.metaKey || isTypingTarget(event.target)) {
      return;
    }
    if (event.key === "?") {
      event.preventDefault();
      openShortcuts();
      return;
    }
    const search = document.querySelector("[data-search-input]");
    if (event.key === "q" && search) {
      event.preventDefault();
      search.focus();
    }
    if (event.key === "j") {
      event.preventDefault();
      globalThis.location.assign("/queue");
    }
    if (event.key === "c") {
      event.preventDefault();
      globalThis.location.assign("/calendar");
    }
    if (event.key === "f") {
      event.preventDefault();
      location.assign("/queue?status=failed");
    }
    if (event.key === "a") {
      event.preventDefault();
      const addTarget = document.querySelector("[data-add-href]")?.dataset.addHref;
      location.assign(addTarget ?? "/movies");
    }
  });
})();

// A scan at work shows how far it is; the page loads again once it is done.
(() => {
  const SCAN_POLL_MS = 2000;
  const RUNNING = "[data-scan-running]";
  if (!document.querySelector(RUNNING)) {
    return;
  }
  const follow = async () => {
    try {
      const response = await fetch(location.pathname, { headers: { accept: "text/html" } });
      if (response.ok) {
        const page = new DOMParser().parseFromString(await response.text(), "text/html");
        const fresh = page.querySelector(RUNNING);
        if (!fresh) {
          location.reload();
          return;
        }
        document.querySelector(RUNNING)?.replaceWith(fresh);
      }
    } catch {
      // The next look tries again.
    }
    setTimeout(follow, SCAN_POLL_MS);
  };
  setTimeout(follow, SCAN_POLL_MS);
})();
