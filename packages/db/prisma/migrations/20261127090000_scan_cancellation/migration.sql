-- PostgreSQL remains the cancellation authority. Redis jobs may outlive this transition.
ALTER TYPE "ScanStatus" ADD VALUE IF NOT EXISTS 'cancelled';
ALTER TABLE "Scan" ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMP(3);
