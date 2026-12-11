/* eslint-disable import/unambiguous -- served directly to the browser as a classic script */
(function themeBoot() {
  const root = document.documentElement;
  root.classList.add("js");
  try {
    const theme = localStorage.getItem("cevarr-theme");
    if (theme === "light" || theme === "dark") {
      root.dataset.colorScheme = theme;
    }
  } catch {
    /* storage can be unavailable in private contexts */
  }
})();
