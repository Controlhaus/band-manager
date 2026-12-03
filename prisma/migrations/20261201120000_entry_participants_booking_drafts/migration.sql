-- AlterEnum
ALTER TYPE "BookingStatus" ADD VALUE 'DRAFT';

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'GIG_NOTIFICATION';

-- CreateTable
CREATE TABLE "entry_participant" (
    "id" TEXT NOT NULL,
    "entryId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "notifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "entry_participant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "entry_participant_userId_idx" ON "entry_participant"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "entry_participant_entryId_userId_key" ON "entry_participant"("entryId", "userId");

-- AddForeignKey
ALTER TABLE "entry_participant" ADD CONSTRAINT "entry_participant_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "calendar_entry"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "entry_participant" ADD CONSTRAINT "entry_participant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill: every existing entry × current act members (preserves behaviour).
INSERT INTO "entry_participant" ("id", "entryId", "userId")
SELECT gen_random_uuid()::text, ce."id", am."userId"
FROM "calendar_entry" ce
JOIN "act_membership" am ON am."actId" = ce."actId";
