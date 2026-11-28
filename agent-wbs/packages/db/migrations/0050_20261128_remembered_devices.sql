CREATE TABLE remembered_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  created_at timestamptz DEFAULT now() NOT NULL,
  updated_at timestamptz DEFAULT now() NOT NULL,
  token_hmac text NOT NULL,
  pin_tag text NOT NULL,
  last_used_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  CONSTRAINT remembered_devices_token_hmac_unique UNIQUE(token_hmac)
);
--> statement-breakpoint
ALTER TABLE remembered_devices OWNER TO awbs_data_owner;
--> statement-breakpoint
CREATE TRIGGER guard_truncate BEFORE TRUNCATE ON remembered_devices FOR EACH STATEMENT EXECUTE FUNCTION public.awbs_immutable();
--> statement-breakpoint
CREATE TRIGGER touch_updated BEFORE UPDATE ON remembered_devices FOR EACH ROW EXECUTE FUNCTION public.awbs_touch();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON remembered_devices TO awbs_app;
