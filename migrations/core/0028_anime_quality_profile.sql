INSERT INTO quality_profiles
  (name, media_type, qualities, codec_preference, hdr_preference, cutoff, quality_delays, created_at)
VALUES
  (
    'Anime Standard',
    'anime',
    '[{"resolution":"1080p","source":"BluRay"},{"resolution":"1080p","source":"WEB-DL"},{"resolution":"1080p","source":"Unstated"},{"resolution":"720p","source":"BluRay"},{"resolution":"720p","source":"WEB-DL"},{"resolution":"720p","source":"Unstated"}]',
    '["HEVC","H.264"]',
    '["Dolby Vision","HDR10","HDR"]',
    2,
    '[0,0,0,0,0,0]',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
