const PATHS: Record<string, string> = {
  dashboard:
    '<rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" />',
  menu: '<path d="M4 7h16M4 12h16M4 17h16" />',
  wanted: '<circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4" />',
  watched: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" />',
  calendar:
    '<rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /><path d="M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01" />',
  queue: '<path d="M4 6h16M4 12h16M4 18h10" /><circle cx="19" cy="18" r="2.5" />',
  requests:
    '<path d="M4 13V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v7" /><path d="M4 13h5l1.5 3h3L15 13h5v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8" /><path d="M3 3v5h5" /><path d="M12 7v5l3 2" />',
  undo: '<path d="M9 14 4 9l5-5" /><path d="M4 9h9a7 7 0 0 1 0 14h-3" />',
  tv: '<rect x="2.5" y="4" width="19" height="13" rx="2" /><path d="M8 21h8M12 17v4" />',
  anime: '<path d="m12 3 2.7 5.8 6.3.7-4.7 4.3 1.3 6.2-5.6-3.1L6.4 20l1.3-6.2L3 9.5l6.3-.7z" />',
  movies: '<rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 9h18M3 15h18M8 4v5M8 15v5M16 4v5M16 15v5" />',
  music: '<path d="M9 18V5l11-2v13" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="17.5" cy="16" r="2.5" />',
  books:
    '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z" /><path d="M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5" />',
  subtitles: '<rect x="3" y="5" width="18" height="14" rx="2" /><path d="M7 11h4M14 11h3M7 15h7M17 15h0" />',
  settings:
    '<path d="M4 6h10M18 6h2M4 12h2M10 12h10M4 18h10M18 18h2" /><circle cx="16" cy="6" r="2" /><circle cx="8" cy="12" r="2" /><circle cx="16" cy="18" r="2" />',
  scan: '<path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" /><circle cx="12" cy="12" r="3.5" />',
  search: '<circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />',
  sun: '<circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />',
  health: '<path d="M3 12h4l3-8 4 16 3-8h4" />',
  server: '<path d="M4 5h16v11H4z" /><path d="M10 8v5l4-2.5L10 8ZM8 20h8" />',
  moon: '<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />',
  logout: '<path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3" /><path d="M16 8l4 4-4 4M20 12H9" />',
  plus: '<path d="M12 5v14M5 12h14" />',
  left: '<path d="m14 6-6 6 6 6" />',
  right: '<path d="m10 6 6 6-6 6" />',
  alert: '<path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 9v5M12 17.5h.01" />',
  check: '<path d="m4 12 5 5L20 6" />',
  close: '<path d="M6 6l12 12M18 6 6 18" />',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8L3 5Z" />',
};

export function icon(name: string, className = ""): string {
  const resolved = name ?? "dashboard";
  const element: unknown = (
    <svg
      class={className === "" ? "icon" : [`icon ${className}`]}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <use href={`#icon-${resolved}`}></use>
    </svg>
  );
  if (typeof element !== "string") {
    throw new TypeError("icon element must be synchronous");
  }
  return element;
}

export function iconSprite(): string {
  const symbols = Object.entries(PATHS)
    .map(
      ([name, path]) =>
        `<symbol id="icon-${name}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${path}</symbol>`,
    )
    .join("");
  const element: unknown = (
    <svg class="sprite" aria-hidden="true" focusable="false" width={0} height={0}>
      {symbols}
    </svg>
  );
  if (typeof element !== "string") {
    throw new TypeError("icon sprite element must be synchronous");
  }
  return element;
}
