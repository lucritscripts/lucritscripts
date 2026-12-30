-- AI Production Studio (Dec 2026): /admin, YT Automation. Additive only.
-- The Worker creates these itself on first use (ensureYtSchema); this is the record.
CREATE TABLE IF NOT EXISTS yt_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, game TEXT NOT NULL DEFAULT '',
  script_name TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
  script_code TEXT NOT NULL DEFAULT '', keyless TEXT NOT NULL DEFAULT '', category TEXT NOT NULL DEFAULT '',
  executor_id TEXT NOT NULL DEFAULT '', features TEXT NOT NULL DEFAULT '', analysis TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '{}', thumb_prompt TEXT NOT NULL DEFAULT '', web_descr TEXT NOT NULL DEFAULT '',
  listing_id TEXT NOT NULL DEFAULT '', listing_url TEXT NOT NULL DEFAULT '', listing_at INTEGER NOT NULL DEFAULT 0,
  listing_thumb TEXT NOT NULL DEFAULT '', voice_prompt TEXT NOT NULL DEFAULT '', script_text TEXT NOT NULL DEFAULT '',
  yt_title TEXT NOT NULL DEFAULT '', yt_descr TEXT NOT NULL DEFAULT '', yt_tags TEXT NOT NULL DEFAULT '',
  yt_hashtags TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  running INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0, stages TEXT NOT NULL DEFAULT '{}',
  owner_id TEXT NOT NULL DEFAULT '', review TEXT NOT NULL DEFAULT '{}', approved_at INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT '', ai_label INTEGER NOT NULL DEFAULT 0, upload TEXT NOT NULL DEFAULT '{}',
  youtube_id TEXT NOT NULL DEFAULT '', youtube_url TEXT NOT NULL DEFAULT '', verified TEXT NOT NULL DEFAULT '{}',
  profile_version INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL );
CREATE TABLE IF NOT EXISTS yt_files (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  mime TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL DEFAULT 0, location TEXT NOT NULL DEFAULT '',
  chunks INTEGER NOT NULL DEFAULT 0, r2_key TEXT NOT NULL DEFAULT '', upload_id TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '', based_on TEXT NOT NULL DEFAULT '', ready INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL );
CREATE INDEX IF NOT EXISTS yt_files_project ON yt_files(project_id, kind);
CREATE TABLE IF NOT EXISTS yt_file_chunks (
  file_id TEXT NOT NULL, n INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (file_id, n) );
CREATE TABLE IF NOT EXISTS yt_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, project_id TEXT NOT NULL DEFAULT '',
  project TEXT NOT NULL DEFAULT '', action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  failed INTEGER NOT NULL DEFAULT 0 );
CREATE INDEX IF NOT EXISTS yt_log_project ON yt_log(project_id, id);
CREATE TABLE IF NOT EXISTS yt_profile (
  version INTEGER PRIMARY KEY, at INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', data TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS yt_settings ( key TEXT PRIMARY KEY, value TEXT NOT NULL );
