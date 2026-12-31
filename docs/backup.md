# Backup and restore

Cevarr makes a backup once a day while it runs, and one before an update changes the database; when the one before an update fails, Cevarr does not start and leaves the database as it is. Settings → Backups lists, downloads, restores and deletes them, and makes one on request. The last 7 of each kind are kept in `$CEVARR_DATA_DIR/backups`. A failed daily backup shows on the dashboard.

A backup is one file: a copy of the database, with `cevarr.config.json` stored inside. Sign-ins are left out, media files too. The folder is on the same disk as the database, so store a copy somewhere else as well. Backups contain your saved passwords and API keys in readable form.

To restore, choose Restore at a backup in Settings → Backups, or upload one, then restart Cevarr. The file is checked first: Cevarr refuses one that is damaged, not a Cevarr backup or from a newer version. At the restart it replaces the database and `cevarr.config.json`; what was there before is kept as a backup of the kind "Before a restore". Then log in with the password from the restored backup. On a new installation, finish the setup first.

An upload can be up to 128 MB. Copy a larger file into `$CEVARR_DATA_DIR/backups` under its original name, and it shows in the list.

When Cevarr does not start at all, restore by hand with the app stopped:

```sh
cd "$CEVARR_DATA_DIR"
mv cevarr.db cevarr.db.old
rm -f cevarr.db-wal cevarr.db-shm
cp backups/cevarr-2026-12-28T030000Z-daily.db cevarr.db
```

If `cevarr.config.json` is lost too, take it from the backup before starting: `sqlite3 cevarr.db "SELECT config FROM cevarr_backup" > cevarr.config.json`.
