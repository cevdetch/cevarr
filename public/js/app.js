/* eslint-disable import/unambiguous -- served directly to the browser as a classic script */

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
    const headers = Array.from(headerRow.cells, (cell) => (cell.textContent || "").trim());
    for (const body of table.tBodies) {
      for (const row of body.rows) {
        if (row.querySelector("th")) {
          continue;
        }
        for (const cell of row.cells) {
          if (Object.hasOwn(cell.dataset, "label")) {
            continue;
          }
          if (cell.hasAttribute("colspan")) {
            cell.dataset.label = "";
            continue;
          }
          cell.dataset.label = headers[cell.cellIndex] || "";
        }
      }
    }
  }
};

labelTables();

(() => {
  const root = document.documentElement;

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

  const syncThemeToggle = () => {
    const toggle = document.querySelector("[data-theme-toggle]");
    if (!toggle) {
      return;
    }
    const light = root.dataset.colorScheme === "light";
    toggle.setAttribute("aria-label", light ? "Switch to dark theme" : "Switch to light theme");
    toggle.setAttribute("aria-pressed", String(light));
  };

  const themeToggle = document.querySelector("[data-theme-toggle]");
  if (themeToggle) {
    themeToggle.addEventListener("click", () => {
      applyTheme(root.dataset.colorScheme === "light" ? "dark" : "light");
      syncThemeToggle();
    });
  }
  syncThemeToggle();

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

  /* Table sorting (search results: seeders/peers) ----------------------- */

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
    for (const button of sortButtons) {
      button.addEventListener("click", () => {
        const key = button.dataset.sortKey;
        const direction = button.dataset.sortDirection === "asc" ? "desc" : "asc";
        button.dataset.sortDirection = direction;
        const arrow = button.querySelector(".sort-arrow");
        if (arrow) {
          arrow.textContent = direction === "asc" ? "↑" : "↓";
        }
        for (const other of sortButtons) {
          if (other !== button) {
            other.dataset.sortDirection = "desc";
            const otherArrow = other.querySelector(".sort-arrow");
            if (otherArrow) {
              otherArrow.textContent = "↓";
            }
          }
        }
        button.setAttribute("aria-sort", direction === "asc" ? "ascending" : "descending");
        const rows = Array.from(tbody.rows);
        const cellIndex = Array.from(table.tHead.rows.item(0).cells).findIndex(
          (cell) => cell.querySelector("[data-sort-key]") === button,
        );
        const numeric = (row) => {
          const cell = row.cells.item(cellIndex);
          if (!cell) {
            return 0;
          }
          const tagged = cell.querySelector("[data-sort-value]");
          const raw = tagged ? tagged.dataset.sortValue : cell.textContent;
          const parsed = Number.parseFloat(String(raw || "").replaceAll(",", ""));
          return Number.isFinite(parsed) ? parsed : 0;
        };
        rows.sort((a, b) =>
          direction === "asc" ? numeric(a) - numeric(b) : numeric(b) - numeric(a),
        );
        for (const row of rows) {
          tbody.append(row);
        }
        const announcer = document.querySelector("[data-sort-announcer]");
        if (announcer) {
          announcer.textContent = `Sorted by ${key} ${direction === "asc" ? "ascending" : "descending"}.`;
        }
      });
    }
  }

  /* Queue polling ------------------------------------------------------ */

  const queue = document.querySelector("[data-queue-live]");
  if (queue) {
    const queueUrl = queue.dataset.queueUrl || "/api/queue";
    const updatedNode = document.querySelector("[data-queue-updated]");
    const announcer = document.querySelector("[data-queue-announcer]");
    let polling = false;

    const updateRow = (download) => {
      const row = queue.querySelector(`[data-download-id="${String(download.id)}"]`);
      if (!row) {
        return;
      }
      const status = row.querySelector('[data-field="status"]');
      if (status && download.status) {
        if (status.firstElementChild) {
          status.firstElementChild.textContent = download.status;
        } else {
          status.textContent = download.status;
        }
      }
      const progress = row.querySelector('[data-field="progress"]');
      if (progress) {
        const value = Math.max(0, Math.min(100, Number(download.progress) || 0));
        progress.setAttribute("aria-valuenow", String(value));
        const bar = progress.querySelector(".progress__bar");
        if (bar) {
          bar.style.width = `${String(value)}%`;
        }
        const label = row.querySelector('[data-field="progress-label"]');
        if (label) {
          label.textContent = `${String(value)}%`;
        }
      }
      const error = row.querySelector('[data-field="error"]');
      if (error) {
        error.textContent = download.error || "—";
      }
      const attempts = row.querySelector('[data-field="attempts"]');
      if (attempts) {
        attempts.textContent = String(download.attempts);
      }
      const peers = row.querySelector('[data-field="numPeers"]');
      if (peers && download.numPeers !== undefined) {
        peers.textContent = String(download.numPeers);
      }
      const seeders = row.querySelector('[data-field="numSeeders"]');
      if (seeders && download.numSeeders !== undefined) {
        seeders.textContent = String(download.numSeeders);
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
        for (const download of downloads) {
          updateRow(download);
        }
        const counts = payload.counts || {};
        for (const [key, value] of Object.entries(counts)) {
          const node = document.querySelector(`[data-queue-count="${key}"]`);
          if (node) {
            node.textContent = String(value);
          }
        }
        if (updatedNode) {
          updatedNode.textContent = `Updated ${new Date().toLocaleTimeString()}`;
        }
        if (announcer) {
          announcer.textContent = "Queue refreshed.";
        }
      } catch {
        if (announcer) {
          announcer.textContent = "Queue refresh failed. Will retry.";
        }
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
})();
