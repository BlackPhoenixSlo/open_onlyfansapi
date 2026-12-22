CREATE TABLE "connect_session" (
	"id" text PRIMARY KEY NOT NULL,
	"team_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"backend" text DEFAULT 'browserbase' NOT NULL,
	"proxy_label" text,
	"redirect_url" text,
	"external_id" text,
	"account_id" integer,
	"username" text,
	"expires_at" timestamp with time zone NOT NULL,
	"connected_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connect_session_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "connect_session" ADD CONSTRAINT "connect_session_team_id_organization_id_fk" FOREIGN KEY ("team_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connect_session_team_id_idx" ON "connect_session" USING btree ("team_id");