PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE memories(id INTEGER PRIMARY KEY,content TEXT,who TEXT,why TEXT,created_at TEXT,project TEXT,session_id TEXT,importance REAL,last_accessed TEXT,access_count INTEGER,type TEXT,tags TEXT,pinned INTEGER);
INSERT INTO "memories" ("rowid","id","content","who","why","created_at","project","session_id","importance","last_accessed","access_count","type","tags","pinned") VALUES (1,1,'Legacy python 0','writer','remember','2026-01-02T03:04:05.000Z','project_0','session_0',0.75,'2026-01-02T03:04:05.000Z',0,'fact','one, two',1);
INSERT INTO "memories" ("rowid","id","content","who","why","created_at","project","session_id","importance","last_accessed","access_count","type","tags","pinned") VALUES (2,2,'Legacy python 1','writer','remember','2026-01-02T03:04:05.000Z','project_1','session_1',0.75,'2026-01-02T03:04:05.000Z',1,'fact','one, two',0);
INSERT INTO "memories" ("rowid","id","content","who","why","created_at","project","session_id","importance","last_accessed","access_count","type","tags","pinned") VALUES (3,3,'Legacy python 2','writer','remember','2026-01-02T03:04:05.000Z','project_2','session_2',0.75,'2026-01-02T03:04:05.000Z',2,'fact','one, two',0);
PRAGMA user_version=0;
COMMIT;
PRAGMA foreign_keys=OFF;
