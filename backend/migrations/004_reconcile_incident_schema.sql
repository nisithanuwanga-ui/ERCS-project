ALTER TABLE incidents ADD COLUMN IF NOT EXISTS incident_type text;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS latitude double precision;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS longitude double precision;

DO $$
BEGIN
  ALTER TABLE incidents DROP CONSTRAINT IF EXISTS incidents_status_check;
  ALTER TABLE incidents ADD CONSTRAINT incidents_status_check 
    CHECK (status IN ('reported','active','controlled','investigating','responding','resolved','closed'));
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

UPDATE incidents 
SET incident_type = (SELECT name FROM reference_data WHERE id = incidents.category_id)
WHERE incident_type IS NULL;
