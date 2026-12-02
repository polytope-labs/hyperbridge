-- AlterTable
ALTER TABLE "OutboundRotationClaims" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OutboundRotationClaims" ADD COLUMN "failing_since" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OutboundRotationClaims" ADD COLUMN "next_attempt_at" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "OutboundRequestClaims" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OutboundRequestClaims" ADD COLUMN "failing_since" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "OutboundRequestClaims" ADD COLUMN "next_attempt_at" INTEGER NOT NULL DEFAULT 0;
