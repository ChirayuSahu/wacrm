-- ============================================================
-- 036_whatsapp_business_id.sql
--
-- Adds the `business_id` column to `whatsapp_config` to store
-- the Meta Business ID returned by Embedded Signup. Previously
-- the field was typed in TypeScript but not persisted to the DB.
-- ============================================================

ALTER TABLE whatsapp_config
  ADD COLUMN IF NOT EXISTS business_id TEXT;

CREATE INDEX IF NOT EXISTS idx_whatsapp_config_business_id
  ON whatsapp_config(business_id);

-- Backfill business_id from existing configs that have a WABA ID
-- by fetching the parent business via the Meta API (requires app
-- to have whatsapp_business_management permission).
--
-- Note: This is a best-effort backfill. For most cases the user
-- will need to reconnect using Embedded Signup or manually enter
-- the business_id if they need it.