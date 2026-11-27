import { z } from "zod";
import { protectedProc, router } from "../trpc";
import { prisma } from "../../../prisma/lib/prisma";
import { TRPCError } from "@trpc/server";
import { assertCan } from "@/lib/permissions";
import { publishToMCU } from "@/lib/mqtt-publish";
import {
  MESH_MAX_HOPS_CAP,
  PAIRING_SECONDS_CAP,
  meshCfg,
  meshTopic,
  type MeshSensorForConfig,
} from "@/lib/mesh-config";

async function loadMeshSensors(mcuId: string): Promise<MeshSensorForConfig[]> {
  return prisma.sensor.findMany({
    where: { fk_mcu: mcuId, isActive: true, meshSensorId: { not: null } },
    orderBy: { meshSensorId: "asc" },
    select: {
      id: true,
      meshSensorId: true,
      meshPin: true,
      sensorType: { select: { meshDriver: true } },
    },
  });
}

export const meshRouter = router({
  // ── Read the mesh state of one MCU ───────────────────────────────
  getState: protectedProc
    .input(z.object({ mcuId: z.string() }))
    .query(async ({ input, ctx }) => {
      const mcu = await prisma.mCU.findUnique({
        where: { id: input.mcuId },
        select: {
          id: true,
          name: true,
          meshId: true,
          isGateway: true,
          maxHops: true,
          macAddress: true,
          configVersion: true,
          reportedConfigVersion: true,
          reportIntervalSec: true,
          isActive: true,
          status: true,
          lastSeenAt: true,
          fk_irrigationField: true,
          irrigationField: {
            select: { pairingMaxSeconds: true, fk_FarmingUnit: true },
          },
        },
      });
      if (!mcu) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "mcu", mcu.fk_irrigationField, "canRead");

      // Pairing is field-wide: one open window covers every device class.
      const pairing = await prisma.meshPairingWindow.findFirst({
        where: {
          fk_irrigationField: mcu.fk_irrigationField,
          pairedAt: null,
          expiresAt: { gt: new Date() },
        },
        orderBy: { createdAt: "desc" },
      });

      return {
        ...mcu,
        pairingMaxSeconds: mcu.irrigationField.pairingMaxSeconds,
        farmId: mcu.irrigationField.fk_FarmingUnit,
        pairing,
        configInSync:
          mcu.reportedConfigVersion !== null &&
          mcu.reportedConfigVersion >= mcu.configVersion,
      };
    }),

  // ── Open the field-wide pairing window ───────────────────────────
  // The gateway only sets its "pairing open" beacon flag; the server still
  // accepts a PAIR_REQ only for an active MCU of this field, inside the window.
  openPairing: protectedProc
    .input(
      z.object({
        irrigationFieldId: z.string(),
        // Defaults to 10 minutes, capped by the field's pairingMaxSeconds.
        seconds: z.number().int().min(60).max(PAIRING_SECONDS_CAP).optional(),
        // Replacing a board: allow the new MAC to bind over the old one.
        replace: z.boolean().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const field = await prisma.irrigationField.findUnique({
        where: { id: input.irrigationFieldId },
        select: {
          id: true,
          fk_FarmingUnit: true,
          pairingMaxSeconds: true,
        },
      });
      if (!field) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "irrigationField", field.id, "canUpdate");

      const maxSeconds = Math.min(
        Math.max(field.pairingMaxSeconds, 60),
        PAIRING_SECONDS_CAP
      );
      const seconds = Math.min(input.seconds ?? 600, maxSeconds);

      const now = new Date();
      const expiresAt = new Date(now.getTime() + seconds * 1000);

      // One open window per field: expire the older ones.
      await prisma.meshPairingWindow.updateMany({
        where: {
          fk_irrigationField: field.id,
          pairedAt: null,
          expiresAt: { gt: now },
        },
        data: { expiresAt: now },
      });

      const window = await prisma.meshPairingWindow.create({
        data: {
          fk_irrigationField: field.id,
          expiresAt,
          allowReplace: input.replace,
          createdById: ctx.user.id,
        },
      });

      await publishToMCU(meshTopic(field.fk_FarmingUnit, field.id), {
        cmd: "pairing",
        open: true,
        seconds,
      });

      return {
        window,
        expiresAt,
        farmId: field.fk_FarmingUnit,
        fieldId: field.id,
      };
    }),

  // ── Close the window early ───────────────────────────────────────
  closePairing: protectedProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const field = await prisma.irrigationField.findUnique({
        where: { id: input.irrigationFieldId },
        select: { id: true, fk_FarmingUnit: true },
      });
      if (!field) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "irrigationField", field.id, "canUpdate");

      const now = new Date();
      await prisma.meshPairingWindow.updateMany({
        where: {
          fk_irrigationField: field.id,
          pairedAt: null,
          expiresAt: { gt: now },
        },
        data: { expiresAt: now },
      });

      await publishToMCU(meshTopic(field.fk_FarmingUnit, field.id), {
        cmd: "pairing",
        open: false,
      });

      return { ok: true };
    }),

  // ── Hop limit of the gateway MCU (travels in the beacon) ─────────
  setNetwork: protectedProc
    .input(
      z.object({
        mcuId: z.string(),
        maxHops: z.number().int().min(1).max(MESH_MAX_HOPS_CAP),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const mcu = await prisma.mCU.findUnique({
        where: { id: input.mcuId },
        include: { irrigationField: { include: { FarmingUnit: true } } },
      });
      if (!mcu) throw new TRPCError({ code: "NOT_FOUND" });
      if (!mcu.isGateway) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Seul le MCU passerelle peut définir la limite de sauts.",
        });
      }

      await assertCan(ctx.user.id, "mcu", mcu.fk_irrigationField, "canUpdate");

      const updated = await prisma.mCU.update({
        where: { id: mcu.id },
        data: { maxHops: input.maxHops },
      });

      // Retained: a gateway that reboots immediately gets the current limit back.
      await publishToMCU(
        meshTopic(mcu.irrigationField.FarmingUnit!.id, mcu.fk_irrigationField),
        { cmd: "network", maxHops: input.maxHops },
        { retain: true }
      );

      return updated;
    }),

  // ── Resend the desired CONFIG (manual retry from the UI) ─────────
  resendConfig: protectedProc
    .input(z.object({ mcuId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const mcu = await prisma.mCU.findUnique({
        where: { id: input.mcuId },
        include: { irrigationField: { include: { FarmingUnit: true } } },
      });
      if (!mcu) throw new TRPCError({ code: "NOT_FOUND" });
      if (mcu.meshId === null) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "MCU sans meshId" });
      }

      await assertCan(ctx.user.id, "mcu", mcu.fk_irrigationField, "canUpdate");

      const sensors = await loadMeshSensors(mcu.id);
      const actuators = await prisma.actuator.findMany({
        where: { fk_mcu: mcu.id, isActive: true, meshActuatorId: { not: null } },
        orderBy: { meshActuatorId: "asc" },
        select: { id: true, meshActuatorId: true, meshPin: true },
      });
      await publishToMCU(
        meshTopic(mcu.irrigationField.FarmingUnit!.id, mcu.fk_irrigationField),
        {
          cmd: "config",
          id: mcu.meshId,
          cfg: meshCfg(mcu, sensors, actuators),
        }
      );

      return { ok: true, version: mcu.configVersion };
    }),
});
