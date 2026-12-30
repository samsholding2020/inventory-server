import { identityKeys } from "./safety.js";
import { DatabaseSync } from "node:sqlite";
import type { ConversionPreview, PreviewStore } from "./conversion-service.js";

// Each deployment must share one database. A failed/ambiguous remote write
// retains its reservation until an operator reconciles the external result.
export class SqlitePreviewStore implements PreviewStore {
  private db: DatabaseSync;
  readonly durable: boolean;
  constructor(path: string) {
    if (!path || path.startsWith("file:"))
      throw new Error("Use a filesystem path or :memory:.");
    this.durable = path !== ":memory:";
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL,
        status TEXT NOT NULL, actor TEXT, transaction_id TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_scope ON previews(scope)
        WHERE status='applying';
      CREATE TABLE IF NOT EXISTS conversion_events (
        seq INTEGER PRIMARY KEY, event_time TEXT NOT NULL, event TEXT NOT NULL,
        preview_id TEXT NOT NULL, user_id TEXT NOT NULL, snapshot TEXT NOT NULL,
        transaction_id TEXT
      );`);
  }
  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private record(id: string) {
    this.db
      .prepare(
        `INSERT INTO conversion_events
      (event_time,event,preview_id,user_id,snapshot,transaction_id)
      SELECT ?,status,id,actor,body,transaction_id FROM previews WHERE id=?`,
      )
      .run(new Date().toISOString(), id);
  }
  async save(p: ConversionPreview) {
    this.transaction(() => {
      // Serialize all writes for a store, even when mapping configuration changes.
      const scope = JSON.stringify([p.shopDomain, p.locationId]);
      this.db
        .prepare(
          "INSERT INTO previews(id,scope,body,status,actor) VALUES(?,?,?,'preview',?)",
        )
        .run(p.previewId, scope, JSON.stringify(p), p.requestedBy);
      this.record(p.previewId);
    });
  }
  async get(id: string): Promise<ConversionPreview | null> {
    const row = this.db.prepare("SELECT body FROM previews WHERE id=?").get(id);
    return row ? JSON.parse(String(row.body)) : null;
  }
  async claim(id: string, actor: string) {
    this.transaction(() => {
      const row = this.db
        .prepare("SELECT status,scope FROM previews WHERE id=?")
        .get(id);
      if (row?.status !== "preview")
        throw new Error(
          "Conversion already applied, invalidated or pending reconciliation.",
        );
      if (
        this.db
          .prepare("SELECT 1 FROM previews WHERE scope=? AND status='applying'")
          .get(row.scope)
      )
        throw new Error("Store has an adjustment pending reconciliation.");
      this.db
        .prepare("UPDATE previews SET status='applying',actor=? WHERE id=?")
        .run(actor, id);
      this.record(id);
    });
  }
  async finish(
    id: string,
    result: "applied" | "stale",
    transactionId: string | null,
  ) {
    this.transaction(() => {
      const updated = this.db
        .prepare(
          "UPDATE previews SET status=?,transaction_id=? WHERE id=? AND status='applying'",
        )
        .run(result, transactionId, id);
      if (updated.changes !== 1) throw new Error("No active reservation.");
      this.record(id);
      if (result === "applied") {
        const applied = this.db
          .prepare("SELECT body,scope FROM previews WHERE id=?")
          .get(id)!;
        const affected = new Set(
          identityKeys(JSON.parse(String(applied.body)).mapping),
        );
        const pending = this.db
          .prepare(
            "SELECT id,body FROM previews WHERE scope=? AND status='preview'",
          )
          .all(applied.scope);
        for (const row of pending) {
          if (
            !identityKeys(JSON.parse(String(row.body)).mapping).some((key) =>
              affected.has(key),
            )
          )
            continue;
          this.db
            .prepare("UPDATE previews SET status='superseded' WHERE id=?")
            .run(row.id);
          this.record(String(row.id));
        }
      }
    });
  }
  events() {
    return this.db
      .prepare("SELECT * FROM conversion_events ORDER BY seq")
      .all();
  }
  close() {
    this.db.close();
  }
}

export class MemoryPreviewStore extends SqlitePreviewStore {
  constructor() {
    super(":memory:");
  }
}
