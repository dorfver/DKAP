-- v46f (Mitesh 30-Nov 23:44 "finalized"; Decision Log 3.35): portal version at the bottom right, About page,
-- a one-time "what changed" note per user and version, and a TEST / UAT label in the top bar.
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS seen_release text;
INSERT INTO setting(key, value, description) VALUES
 ('portal_display', '{"showBuildTime":true,"envLabel":"TEST"}',
  'Bottom-right version line and top-bar label: showBuildTime (false at go-live: only the version shows), envLabel (e.g. TEST or UAT; empty on production)')
ON CONFLICT (key) DO NOTHING;
