CREATE TABLE "sandbox_message" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"team_id" text NOT NULL,
	"account_id" integer NOT NULL,
	"fan_id" integer NOT NULL,
	"idempotency_key" text,
	"text" text NOT NULL,
	"price" double precision NOT NULL,
	"locked_text" boolean NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_key" ADD COLUMN "sandbox" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_message" ADD CONSTRAINT "sandbox_message_team_id_organization_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandbox_message_team_seq_idx" ON "sandbox_message" USING btree ("team_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_message_idempotency_idx" ON "sandbox_message" USING btree ("team_id","account_id","idempotency_key") WHERE "sandbox_message"."idempotency_key" is not null;--> statement-breakpoint
CREATE INDEX "sandbox_message_created_idx" ON "sandbox_message" USING btree ("created_at");