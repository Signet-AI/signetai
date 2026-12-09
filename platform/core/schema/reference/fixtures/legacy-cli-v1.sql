PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE memories(id TEXT PRIMARY KEY,content TEXT,type TEXT,source TEXT,importance REAL,tags TEXT,created_at TEXT,updated_at TEXT,accessed_at TEXT,access_count INTEGER);
INSERT INTO "memories" ("rowid","id","content","type","source","importance","tags","created_at","updated_at","accessed_at","access_count") VALUES (1,'legacy_0','Legacy cli 0','fact','source_0',0.75,'["one","two"]','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',0);
INSERT INTO "memories" ("rowid","id","content","type","source","importance","tags","created_at","updated_at","accessed_at","access_count") VALUES (2,'legacy_1','Legacy cli 1','fact','source_1',0.75,'["one","two"]','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',1);
INSERT INTO "memories" ("rowid","id","content","type","source","importance","tags","created_at","updated_at","accessed_at","access_count") VALUES (3,'legacy_2','Legacy cli 2','fact','source_2',0.75,'["one","two"]','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',2);
PRAGMA user_version=0;
COMMIT;
PRAGMA foreign_keys=OFF;
