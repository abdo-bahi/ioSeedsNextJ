-- Mesh field network: numeric node IDs, pairing windows and versioned node config.

-- CreateEnum
CREATE TYPE "MeshRole" AS ENUM ('RELAY', 'LEAF');

-- AlterTable
ALTER TABLE "IrrigationField" ADD COLUMN "meshMaxHops" INTEGER NOT NULL DEFAULT 4;

-- AlterTable
ALTER TABLE "MCU" ADD COLUMN     "meshId" INTEGER,
ADD COLUMN     "meshRole" "MeshRole" NOT NULL DEFAULT 'RELAY',
ADD COLUMN     "configVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "reportedConfigVersion" INTEGER,
ADD COLUMN     "reportIntervalSec" INTEGER NOT NULL DEFAULT 10;

-- AlterTable
ALTER TABLE "Actions" ADD COLUMN     "meshCmdId" INTEGER,
ADD COLUMN     "meshAttempts" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "MeshPairingWindow" (
    "id" TEXT NOT NULL,
    "meshId" INTEGER NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "pairedAt" TIMESTAMP(3),
    "pairedMac" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "fk_irrigationField" TEXT NOT NULL,

    CONSTRAINT "MeshPairingWindow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MCU_fk_irrigationField_meshId_key" ON "MCU"("fk_irrigationField", "meshId");

-- CreateIndex
CREATE INDEX "MeshPairingWindow_fk_irrigationField_expiresAt_idx" ON "MeshPairingWindow"("fk_irrigationField", "expiresAt");

-- CreateIndex
CREATE INDEX "Actions_meshCmdId_idx" ON "Actions"("meshCmdId");

-- AddForeignKey
ALTER TABLE "MeshPairingWindow" ADD CONSTRAINT "MeshPairingWindow_fk_irrigationField_fkey" FOREIGN KEY ("fk_irrigationField") REFERENCES "IrrigationField"("id") ON DELETE CASCADE ON UPDATE CASCADE;
