CREATE TABLE custom_formats (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  conditions TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE quality_profile_formats (
  profile_id INTEGER NOT NULL REFERENCES quality_profiles(id) ON DELETE CASCADE,
  format_id INTEGER NOT NULL REFERENCES custom_formats(id) ON DELETE CASCADE,
  score INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile_id, format_id)
);

CREATE INDEX idx_quality_profile_formats_format_id ON quality_profile_formats(format_id);

-- Seed formats (unattached; assign a score on a quality profile to use them).
INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'REMUX',
  '[{"field":"source","operator":"is","value":"REMUX"}]',
  datetime('now')
);

INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'PROPER',
  '[{"field":"proper","operator":"is","value":"true"}]',
  datetime('now')
);

INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'HEVC x265',
  '[{"field":"codec","operator":"is","value":"HEVC"}]',
  datetime('now')
);

INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'Dolby Vision',
  '[{"field":"hdr","operator":"is","value":"Dolby Vision"}]',
  datetime('now')
);

INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'HDR10+',
  '[{"field":"hdr","operator":"is","value":"HDR10+"}]',
  datetime('now')
);

INSERT OR IGNORE INTO custom_formats (name, conditions, created_at) VALUES (
  'WEB-DL',
  '[{"field":"source","operator":"is","value":"WEB-DL"}]',
  datetime('now')
);
