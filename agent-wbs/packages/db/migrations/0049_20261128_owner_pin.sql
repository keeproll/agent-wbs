DROP TABLE lead_login_tokens;
--> statement-breakpoint
DROP TABLE lead_credentials;
--> statement-breakpoint
DELETE FROM lead_sessions;
--> statement-breakpoint
ALTER TABLE lead_sessions ADD COLUMN pin_hash text NOT NULL;
--> statement-breakpoint
CREATE TABLE login_guards (
  key text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  blocked_until bigint NOT NULL DEFAULT 0,
  seen_at bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE login_guards OWNER TO awbs_data_owner;
--> statement-breakpoint
CREATE TRIGGER guard_truncate BEFORE TRUNCATE ON login_guards FOR EACH STATEMENT EXECUTE FUNCTION public.awbs_immutable();
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON login_guards TO awbs_app;
