-- Episodes of unmonitored seasons start unmonitored so monitoring lives on each
-- episode (and the series), while the season switch decides for new episodes.
UPDATE episodes
SET monitored = 0
WHERE monitored = 1
  AND season_id IN (SELECT id FROM seasons WHERE monitored = 0);
