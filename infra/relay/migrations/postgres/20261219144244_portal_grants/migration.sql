CREATE TABLE "relay_portal_grants" (
	"user_id" varchar(255) PRIMARY KEY,
	"version" text NOT NULL,
	"revoking" boolean DEFAULT false NOT NULL,
	"sealed" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "relay_portal_sign_ins" (
	"user_id" varchar(255) PRIMARY KEY,
	"digest" text NOT NULL UNIQUE,
	"sealed" text NOT NULL,
	"expires_at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_relay_portal_sign_ins_expires" ON "relay_portal_sign_ins" ("expires_at_ms");