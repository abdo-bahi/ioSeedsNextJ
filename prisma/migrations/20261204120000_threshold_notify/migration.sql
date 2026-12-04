-- Per-threshold notification opt-in.
-- Existing rows keep working: they start notifying (default true), and each
-- threshold can be muted from the UI.
ALTER TABLE "Threshold" ADD COLUMN "notify" BOOLEAN NOT NULL DEFAULT true;
