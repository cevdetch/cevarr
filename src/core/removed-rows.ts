import type { Database, SQLQueryBindings } from "bun:sqlite";

type Value = Exclude<SQLQueryBindings, Record<string, unknown>>;
type Row = Readonly<Record<string, Value>>;

interface ForeignKey {
  readonly column: string;
  readonly parent: string;
  readonly parentColumn: string;
  readonly nullable: boolean;
}

interface Table {
  readonly name: string;
  readonly key: readonly string[];
  readonly foreignKeys: readonly ForeignKey[];
}

interface OwnedRow {
  readonly table: string;
  readonly row: Row;
}

/** A row that stays but pointed at a removed one. */
interface Link extends OwnedRow {
  readonly foreignKey: ForeignKey;
}

/** Everything one removal took out of the database, enough to put it back. */
export interface RemovedRows {
  readonly table: string;
  readonly id: number;
  readonly rows: readonly OwnedRow[];
  readonly links: readonly Link[];
  /** When the rows outside the removal that it refers to were created. */
  readonly outside: ReadonlyMap<string, Value>;
}

interface PackedRows extends Omit<RemovedRows, "outside"> {
  readonly outside: readonly (readonly [string, Value])[];
}

/** As text, to be kept in the database. */
export function packRows(removed: readonly RemovedRows[]): string {
  return JSON.stringify(removed.map((entry): PackedRows => ({ ...entry, outside: [...entry.outside] })));
}

function isPacked(value: unknown): value is PackedRows {
  return (
    typeof value === "object" &&
    value !== null &&
    "table" in value &&
    "id" in value &&
    "rows" in value &&
    Array.isArray(value.rows) &&
    "links" in value &&
    Array.isArray(value.links) &&
    "outside" in value &&
    Array.isArray(value.outside)
  );
}

export function unpackRows(text: string): readonly RemovedRows[] {
  const parsed: unknown = JSON.parse(text);
  return Array.isArray(parsed)
    ? parsed
        .filter((value: unknown) => isPacked(value))
        .map(({ id, table, rows, links, outside }): RemovedRows => ({
          id,
          table,
          rows,
          links,
          outside: new Map(outside),
        }))
    : [];
}

/** The values of one column in the removed rows of a table. */
export function removedValues(removed: RemovedRows, table: string, column: string): readonly Value[] {
  return removed.rows.filter((entry) => entry.table === table).map(({ row }) => row[column] ?? null);
}

/**
 * "taken": something in its place meanwhile. "orphaned": a row it cannot be
 * without, such as the artist of an album, was removed as well.
 */
export type RestoreRowsResult = { readonly id: number } | { readonly refused: "taken" | "orphaned" };

/**
 * Rows that go with their parent although the column may be empty. Any other
 * row with an optional reference stays and only loses the reference.
 */
const OWNED: ReadonlySet<string> = new Set([
  "downloads.item_id",
  "history.item_id",
  "blocklist.item_id",
  // Without its version, a file or download would count as one of the item's own.
  "downloads.version_id",
  "media_files.version_id",
  "replacement_requests.version_id",
  "replacement_requests.episode_id",
  "kept_watched_titles.season_id",
]);

function readTables(db: Database): ReadonlyMap<string, Table> {
  const names = db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  const tables = new Map<string, Table>();
  for (const { name } of names) {
    const columns = db
      .query<{ name: string; notnull: number; pk: number }, [string]>(
        'SELECT name, "notnull", pk FROM pragma_table_info(?)',
      )
      .all(name);
    const required = new Set(
      columns.filter((column) => column.notnull === 1 || column.pk > 0).map(({ name: id }) => id),
    );
    const foreignKeys = db
      .query<{ from: string; table: string; to: string | null }, [string]>(
        'SELECT "from", "table", "to" FROM pragma_foreign_key_list(?)',
      )
      .all(name);
    tables.set(name, {
      name,
      key: columns
        .filter((column) => column.pk > 0)
        .toSorted((left, right) => left.pk - right.pk)
        .map((column) => column.name),
      foreignKeys: foreignKeys.map((entry) => ({
        column: entry.from,
        parent: entry.table,
        parentColumn: entry.to ?? "id",
        nullable: !required.has(entry.from),
      })),
    });
  }
  return tables;
}

function identity(table: Table, row: Row): string {
  return JSON.stringify([table.name, ...table.key.map((column) => row[column])]);
}

function isOwned(table: Table, foreignKey: ForeignKey): boolean {
  return !foreignKey.nullable || OWNED.has(`${table.name}.${foreignKey.column}`);
}

function whereKey(table: Table): string {
  return table.key.map((column) => `"${column}" = ?`).join(" AND ");
}

function keyValues(table: Table, row: Row): Value[] {
  return table.key.map((column) => row[column] ?? null);
}

/** One row by one column. */
function findRow(db: Database, key: ForeignKey, value: Value): Row | null {
  return db.query<Row, [Value]>(`SELECT * FROM "${key.parent}" WHERE "${key.parentColumn}" = ?`).get(value);
}

function reference(key: ForeignKey, value: Value): string {
  return JSON.stringify([key.parent, key.parentColumn, value]);
}

/**
 * Removes a row with everything that belongs to it, found through the foreign
 * keys, so a new table is covered without a change here. Null when there is no
 * such row.
 */
export function removeRows(db: Database, name: string, id: number): RemovedRows | null {
  return db.transaction((): RemovedRows | null => {
    const tables = readTables(db);
    const root = tables.get(name);
    const first = db.query<Row, [number]>(`SELECT * FROM "${name}" WHERE id = ?`).get(id);
    if (root === undefined || first === null) {
      return null;
    }

    /** Rows of `table` that point at one of these parents. */
    function pointingAt(table: Table, key: ForeignKey, parents: readonly OwnedRow[]): Row[] {
      const values = parents
        .filter((parent) => parent.table === key.parent)
        .map((parent) => parent.row[key.parentColumn] ?? null);
      return values.length === 0
        ? []
        : db
            .query<Row, [string]>(
              `SELECT * FROM "${table.name}"
               WHERE "${key.column}" IN (SELECT value FROM json_each(?))`,
            )
            .all(JSON.stringify(values));
    }

    const owned = new Map<string, OwnedRow>([[identity(root, first), { table: name, row: first }]]);
    let found: readonly OwnedRow[] = [...owned.values()];
    while (found.length > 0) {
      const next: OwnedRow[] = [];
      for (const table of tables.values()) {
        for (const key of table.foreignKeys.filter((entry) => isOwned(table, entry))) {
          for (const row of pointingAt(table, key, found)) {
            const rowIdentity = identity(table, row);
            if (!owned.has(rowIdentity)) {
              const entry = { table: table.name, row };
              owned.set(rowIdentity, entry);
              next.push(entry);
            }
          }
        }
      }
      found = next;
    }

    const rows = [...owned.values()];
    const links: Link[] = [];
    for (const table of tables.values()) {
      for (const foreignKey of table.foreignKeys.filter((entry) => !isOwned(table, entry))) {
        for (const row of pointingAt(table, foreignKey, rows)) {
          if (!owned.has(identity(table, row))) {
            links.push({ table: table.name, row, foreignKey });
          }
        }
      }
    }

    const outside = new Map<string, Value>();
    for (const { table, row } of rows) {
      for (const key of tables.get(table)?.foreignKeys ?? []) {
        const value = row[key.column] ?? null;
        const parent = value === null ? null : findRow(db, key, value);
        if (parent !== null) {
          outside.set(reference(key, value), parent.created_at ?? null);
        }
      }
    }

    // Order does not matter then: the keys are checked at the end.
    db.run("PRAGMA defer_foreign_keys = ON");
    for (const { table, row, foreignKey } of links) {
      const definition = tables.get(table) ?? root;
      db.query(`UPDATE "${table}" SET "${foreignKey.column}" = NULL WHERE ${whereKey(definition)}`).run(
        ...keyValues(definition, row),
      );
    }
    for (const { table, row } of rows) {
      const definition = tables.get(table) ?? root;
      db.query(`DELETE FROM "${table}" WHERE ${whereKey(definition)}`).run(...keyValues(definition, row));
    }
    return { table: name, id, rows, links, outside };
  })();
}

/** Whether the table's own key is its parent's, as with movies and albums. */
function extendsParent(table: Table, foreignKey: ForeignKey, root: string): boolean {
  return (
    table.name === root ||
    (table.key.length === 1 &&
      table.foreignKeys.some((entry) => entry.parent === root && entry.column === table.key[0]) &&
      foreignKey.parent !== root)
  );
}

export function isConstraintError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.startsWith("SQLITE_CONSTRAINT")
  );
}

/**
 * Puts removed rows back, all or none. SQLite may have given their ids to newer
 * rows; those rows come back under new ids, and what points at them follows.
 */
export function restoreRows(db: Database, removed: RemovedRows): RestoreRowsResult {
  const tables = readTables(db);

  function exists(table: string, id: Value): boolean {
    return db.query<Row, [Value]>(`SELECT 1 FROM "${table}" WHERE id = ?`).get(id) !== null;
  }

  /** Whether the row referred to is still the same one, not a newer one under its id. */
  function isStillThere(key: ForeignKey, value: Value): boolean {
    const parent = findRow(db, key, value);
    return parent !== null && (parent.created_at ?? null) === removed.outside.get(reference(key, value));
  }

  /** The rows that can come back; null when the root cannot. */
  function withParents(): readonly OwnedRow[] | null {
    let { rows } = removed;
    for (;;) {
      const present = new Set<string>();
      for (const { table, row } of rows) {
        for (const column of tables.get(table)?.key ?? []) {
          present.add(JSON.stringify([table, column, row[column]]));
        }
      }
      const kept: OwnedRow[] = [];
      for (const { table, row } of rows) {
        const definition = tables.get(table);
        const next: Record<string, Value> = { ...row };
        let complete = definition !== undefined;
        for (const key of definition?.foreignKeys ?? []) {
          const value = row[key.column] ?? null;
          if (value === null || present.has(reference(key, value)) || isStillThere(key, value)) {
            continue;
          }
          if (key.nullable) {
            next[key.column] = null;
          } else if (definition !== undefined && extendsParent(definition, key, removed.table)) {
            return null;
          } else {
            complete = false;
          }
        }
        if (complete) {
          kept.push({ table, row: next });
        }
      }
      if (kept.length === rows.length) {
        return kept;
      }
      rows = kept;
    }
  }

  /** New ids for the rows whose id is in use, by table and old id. */
  function newIds(rows: readonly OwnedRow[]): ReadonlyMap<string, number> {
    const ids = new Map<string, number>();
    const byTable = Map.groupBy(rows, (entry) => entry.table);
    for (const [name, entries] of byTable) {
      const definition = tables.get(name);
      const isPlainId =
        definition?.key.length === 1 &&
        definition.key[0] === "id" &&
        !definition.foreignKeys.some((key) => key.column === "id");
      const taken = isPlainId ? entries.filter(({ row }) => exists(name, row.id ?? null)) : [];
      if (taken.length === 0) {
        continue;
      }
      const highest = db.query<{ id: number }, []>(`SELECT MAX(id) AS id FROM "${name}"`).get();
      let next = Math.max(highest?.id ?? 0, ...entries.map(({ row }) => Number(row.id)));
      for (const { row } of taken) {
        next += 1;
        ids.set(JSON.stringify([name, row.id]), next);
      }
    }
    return ids;
  }

  try {
    return db.transaction((): RestoreRowsResult => {
      const rows = withParents();
      if (rows === null) {
        return { refused: "orphaned" };
      }
      const ids = newIds(rows);
      const moved = (table: string, value: Value): Value => ids.get(JSON.stringify([table, value])) ?? value;
      /** Follows a key that is itself a reference, as series.item_id is one to items.id. */
      const movedThrough = (key: ForeignKey, value: Value): Value => {
        const next = tables.get(key.parent)?.foreignKeys.find((entry) => entry.column === key.parentColumn);
        return next === undefined ? moved(key.parent, value) : movedThrough(next, value);
      };

      db.run("PRAGMA defer_foreign_keys = ON");
      for (const { table, row } of rows) {
        const foreignKeys = tables.get(table)?.foreignKeys ?? [];
        const columns = Object.keys(row);
        const values = columns.map((column): Value => {
          const value = row[column] ?? null;
          const key = foreignKeys.find((entry) => entry.column === column);
          if (key !== undefined) {
            return movedThrough(key, value);
          }
          return column === "id" ? moved(table, value) : value;
        });
        db.query(
          `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")})
           VALUES (${columns.map(() => "?").join(", ")})`,
        ).run(...values);
      }
      for (const { table, row, foreignKey } of removed.links) {
        const definition = tables.get(table);
        const value = movedThrough(foreignKey, row[foreignKey.column] ?? null);
        const current =
          definition === undefined
            ? null
            : db
                .query<Row, Value[]>(`SELECT * FROM "${table}" WHERE ${whereKey(definition)}`)
                .get(...keyValues(definition, row));
        if (
          definition !== undefined &&
          current !== null &&
          current.created_at === row.created_at &&
          findRow(db, foreignKey, value) !== null
        ) {
          db.query(
            `UPDATE "${table}" SET "${foreignKey.column}" = ?
             WHERE ${whereKey(definition)} AND "${foreignKey.column}" IS NULL`,
          ).run(value, ...keyValues(definition, row));
        }
      }
      return { id: Number(moved(removed.table, removed.id)) };
    })();
  } catch (error) {
    if (isConstraintError(error)) {
      return { refused: "taken" };
    }
    throw error;
  }
}
