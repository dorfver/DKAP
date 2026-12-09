-- v44a (Mitesh 26-Nov 23:32): each user picks the portal colours - GREEN (Dorf Ketal, default) or BLUE (the earlier colours); same screens
ALTER TABLE app_user ADD COLUMN IF NOT EXISTS theme text NOT NULL DEFAULT 'GREEN';
ALTER TABLE app_user DROP CONSTRAINT IF EXISTS app_user_theme_check;
ALTER TABLE app_user ADD CONSTRAINT app_user_theme_check CHECK (theme IN ('GREEN','BLUE'));
