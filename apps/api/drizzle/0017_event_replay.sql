ALTER TABLE "event" ADD COLUMN "seq" bigserial NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "ingested_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "event" ADD COLUMN "payload_bytes" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "event_seq_idx" ON "event" USING btree ("seq");--> statement-breakpoint
CREATE INDEX "event_team_seq_idx" ON "event" USING btree ("team_id","seq");--> statement-breakpoint
CREATE INDEX "event_payload_ingested_idx" ON "event" USING btree ("ingested_at") WHERE "event"."payload" is not null;