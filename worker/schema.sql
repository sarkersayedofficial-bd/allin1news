-- allin1news-db (Cloudflare D1). Safe to run again: everything is IF NOT EXISTS.
-- news.id = published time in seconds * 1,000,000 + hash of the canonical URL,
-- so the primary key is also the "published date" index and retention is a
-- cheap range delete. image_tasks.news_id is the task id.
-- Every extra index costs one more written row per new story (D1 Free allows
-- 100,000 a day), so there is none on language or news.image_status: no query
-- filters on them alone, and the photo queue uses ix_image_tasks_queue.
CREATE TABLE IF NOT EXISTS publishers (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, domain TEXT, home_url TEXT, feed_url TEXT, feed_type TEXT, feed_count INTEGER, country TEXT, region TEXT, language TEXT, category TEXT, status TEXT, health_status TEXT, item_count INTEGER, fails INTEGER, last_ok TEXT, last_checked_at TEXT);
CREATE TABLE IF NOT EXISTS news (id INTEGER PRIMARY KEY, canonical_url TEXT NOT NULL, title TEXT NOT NULL, link TEXT NOT NULL, publisher_id INTEGER, publisher_name TEXT NOT NULL, category TEXT NOT NULL, country TEXT NOT NULL, region TEXT NOT NULL, language TEXT NOT NULL, published_at INTEGER NOT NULL, collected_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, image_url TEXT, image_source TEXT, image_credit TEXT, image_permission_status TEXT NOT NULL DEFAULT 'none', image_status TEXT NOT NULL DEFAULT 'none', group_key TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS ux_news_canonical ON news(canonical_url);
CREATE INDEX IF NOT EXISTS ix_news_country_category ON news(country, category);
CREATE INDEX IF NOT EXISTS ix_news_publisher ON news(publisher_id);
CREATE TABLE IF NOT EXISTS image_tasks (news_id INTEGER PRIMARY KEY, priority INTEGER NOT NULL, rank INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER, next_attempt_at INTEGER, error_message TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS ix_image_tasks_queue ON image_tasks(status, priority, rank);
CREATE TABLE IF NOT EXISTS image_cache (cache_key TEXT PRIMARY KEY, image_url TEXT, source_url TEXT, attribution TEXT, permission_status TEXT, result_status TEXT, last_checked_at INTEGER, expires_at INTEGER) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS system_logs (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT, level TEXT, message TEXT, data TEXT);
CREATE TABLE IF NOT EXISTS app_metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER) WITHOUT ROWID;
INSERT OR REPLACE INTO app_metadata VALUES ('schema_version', '1', unixepoch() * 1000);
