UPDATE settings
SET value = value || ',report',
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key LIKE 'notifications.%.events'
  AND (',' || value || ',') LIKE '%,request,%'
  AND (',' || value || ',') NOT LIKE '%,report,%';
