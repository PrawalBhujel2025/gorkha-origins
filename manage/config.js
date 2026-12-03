/**
 * Gorkha Origins — Management Console Configuration
 *
 * To enable multi-device Cloud Sync & real Owner Authentication:
 * 1. Create a free project at https://supabase.com
 * 2. Run the SQL inside `manage/supabase-schema.sql` in your Supabase SQL Editor
 * 3. Create your Owner user in Supabase -> Authentication -> Users (and disable public signups)
 * 4. Paste your Project URL and Anon Key below, then commit and push.
 *
 * Leave empty to use Local Device Mode (saved in browser) or connect temporarily from the login screen.
 */
window.GORKHA_MANAGE_CONFIG = {
  SUPABASE_URL: "",
  SUPABASE_ANON_KEY: ""
};
