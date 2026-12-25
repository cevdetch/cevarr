INSERT INTO quality_profiles (name, media_type, qualities, cutoff, quality_delays, created_at)
VALUES
  (
    'Ebook Standard',
    'ebooks',
    '[{"resolution":"EPUB","source":"Ebook"},{"resolution":"AZW3","source":"Ebook"},{"resolution":"MOBI","source":"Ebook"},{"resolution":"PDF","source":"Ebook"}]',
    2,
    '[0,0,0,1440]',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  ),
  (
    'Audiobook Standard',
    'audiobooks',
    '[{"resolution":"M4B","source":"Audiobook"},{"resolution":"MP3","source":"Audiobook"},{"resolution":"Unstated","source":"Audiobook"}]',
    2,
    '[0,0,0]',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  );
