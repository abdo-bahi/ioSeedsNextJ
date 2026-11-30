import { z } from "zod"
import { protectedProc, router } from "../trpc"
import { prisma } from "../../../prisma/lib/prisma"
import { syncThresholdsToGateway } from "./device-sync"
import { audit } from "../../lib/audit"
import { assertCan } from "@/lib/permissions"

// Resolve the irrigation field a threshold lives on (via its actuator + MCU)
async function resolveFieldByActuator(fk_actuator: string | null | undefined): Promise<string> {
  if (!fk_actuator) return ""
  const actuator = await prisma.actuator.findUnique({
    where:   { id: fk_actuator },
    select:  { mcu: { select: { fk_irrigationField: true } } },
  })
  return actuator?.mcu?.fk_irrigationField ?? ""
}

export const thresholdRouter = router({

  // ── Get all thresholds for a field ────────────────────────────
  getAllByField: protectedProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .query(async ({ input }) => {
      return prisma.threshold.findMany({
        where: {
          actuator: {
            mcu: { fk_irrigationField: input.irrigationFieldId }
          }
        },
        orderBy: { priority: "asc" },
        include: {
          sensor:   { select: { name: true, fk_sensorType: true, unit: true } },
          actuator: { select: { name: true, actuatorType: { select: { name: true } } } },
        }
      })
    }),

  // ── Get thresholds for a specific MCU (sent to device) ────────
  getAllByMCU: protectedProc
    .input(z.object({ mcuId: z.string() }))
    .query(async ({ input }) => {
      return prisma.threshold.findMany({
        where: {
          isActive: true,
          actuator: { fk_mcu: input.mcuId }
        },
        orderBy: { priority: "asc" },
        select: {
          id:            true,
          priority:      true,
          minValue:      true,
          maxValue:      true,
          minValueAction: true,
          maxValueAction: true,
          fk_sensor:     true,
          fk_actuator:   true,
        }
      })
    }),

  // ── Create ────────────────────────────────────────────────────
  create: protectedProc
    .input(z.object({
      name:           z.string().optional(),
      priority:       z.number().min(1).default(1),
      isActive:       z.boolean().default(true),
      fk_sensor:      z.string().optional(),
      fk_actuator:    z.string(),
      sensorIds:      z.array(z.string()).optional(),
      aggregation:    z.string().optional(),
      divisor:        z.number().optional(),
      actions:        z.any().optional(),
      minValue:       z.number().nullable().optional(),
      maxValue:       z.number().nullable().optional(),
      minValueAction: z.boolean().nullable().optional(),
      maxValueAction: z.boolean().nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await assertCan(ctx.user.id, "thresholds", await resolveFieldByActuator(input.fk_actuator), "canCreate")

      const threshold = await prisma.threshold.create({ data: input })

      await audit({
        tableName: "Threshold",
        rowId: threshold.id,
        action: "INSERT",
        newValue: {
          name: threshold.name ?? null,
          priority: threshold.priority,
          fk_sensor: threshold.fk_sensor,
          fk_actuator: threshold.fk_actuator,
          minValue: threshold.minValue ?? null,
          maxValue: threshold.maxValue ?? null,
          isActive: threshold.isActive,
        },
        fk_user: ctx.user.id,
      })

      // Sync thresholds to MCU
      const actuator = await prisma.actuator.findUnique({
        where: { id: input.fk_actuator },
        select: { fk_mcu: true }
      })
      if (actuator?.fk_mcu) {
        const fid = await resolveFieldByActuator(input.fk_actuator);
        if (fid) await syncThresholdsToGateway(fid);
      }

      return threshold
    }),

  // ── Update ────────────────────────────────────────────────────
  update: protectedProc
    .input(z.object({
      id:             z.string(),
      name:           z.string().optional(),
      priority:       z.number().min(1).optional(),
      isActive:       z.boolean().optional(),
      fk_sensor:      z.string().optional(),
      fk_actuator:    z.string().optional(),
      sensorIds:      z.array(z.string()).optional(),
      aggregation:    z.string().optional(),
      divisor:        z.number().optional(),
      actions:        z.any().optional(),
      minValue:       z.number().nullable().optional(),
      maxValue:       z.number().nullable().optional(),
      minValueAction: z.boolean().nullable().optional(),
      maxValueAction: z.boolean().nullable().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input

      const old = await prisma.threshold.findUnique({
        where: { id },
        select: {
          name:            true,
          priority:        true,
          fk_sensor:       true,
          fk_actuator:     true,
          minValue:        true,
          maxValue:        true,
          minValueAction:  true,
          maxValueAction:  true,
          isActive:        true,
        }
      })

      await assertCan(ctx.user.id, "thresholds", await resolveFieldByActuator(old?.fk_actuator), "canUpdate")

      const threshold = await prisma.threshold.update({
        where:   { id },
        data,
        include: { actuator: { select: { fk_mcu: true } } }
      })

      await audit({
        tableName: "Threshold",
        rowId: id,
        action: "UPDATE",
        oldValue: old ?? null,
        newValue: {
          name:           threshold.name ?? null,
          priority:       threshold.priority,
          fk_sensor:      threshold.fk_sensor,
          fk_actuator:    threshold.fk_actuator,
          minValue:       threshold.minValue ?? null,
          maxValue:       threshold.maxValue ?? null,
          minValueAction: threshold.minValueAction ?? null,
          maxValueAction: threshold.maxValueAction ?? null,
          isActive:       threshold.isActive,
        },
        fk_user: ctx.user.id,
      })

      if (threshold.actuator && threshold.actuator.fk_mcu) {
        const f = await resolveFieldByActuator(threshold.fk_actuator);
        if (f) await syncThresholdsToGateway(f);
      }

      return threshold
    }),

  // ── Delete ────────────────────────────────────────────────────
  delete: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const threshold = await prisma.threshold.findUnique({
        where:   { id: input.id },
        include: { actuator: { select: { fk_mcu: true } } }
      })

      await assertCan(ctx.user.id, "thresholds", await resolveFieldByActuator(threshold?.fk_actuator), "canDelete")

      await prisma.threshold.delete({ where: { id: input.id } })

      await audit({
        tableName: "Threshold",
        rowId: input.id,
        action: "DELETE",
        oldValue: threshold
          ? {
              name:       threshold.name ?? null,
              priority:   threshold.priority,
              fk_sensor:  threshold.fk_sensor,
              fk_actuator: threshold.fk_actuator,
            }
          : null,
        fk_user: ctx.user.id,
      })

      if (threshold?.actuator && threshold.actuator.fk_mcu) {
        await syncThresholdsToMCU(threshold.actuator.fk_mcu)
      }

      return { success: true }
    }),

  // ── Toggle active ─────────────────────────────────────────────
  toggleActive: protectedProc
    .input(z.object({ id: z.string(), isActive: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const old = await prisma.threshold.findUnique({
        where:   { id: input.id },
        select:  { isActive: true, fk_actuator: true }
      })

      await assertCan(ctx.user.id, "thresholds", await resolveFieldByActuator(old?.fk_actuator), "canToggle")

      const threshold = await prisma.threshold.update({
        where:   { id: input.id },
        data:    { isActive: input.isActive },
        include: { actuator: { select: { fk_mcu: true } } }
      })

      await audit({
        tableName: "Threshold",
        rowId: input.id,
        action: "UPDATE",
        oldValue: { isActive: old?.isActive ?? null },
        newValue: { isActive: input.isActive },
        fk_user: ctx.user.id,
      })

      if (threshold.actuator && threshold.actuator.fk_mcu) {
        const f = await resolveFieldByActuator(threshold.fk_actuator);
        if (f) await syncThresholdsToGateway(f);
      }

      return threshold
    }),
})

// ── Sync all thresholds for an MCU via MQTT ───────────────────────
async function syncThresholdsToMCU(mcuId: string) {
  const { publishToMCU } = await import("@/lib/mqtt-publish")

  const mcu = await prisma.mCU.findUnique({
    where:   { id: mcuId },
    include: {
      irrigationField: { include: { FarmingUnit: true } }
    }
  })

  if (!mcu) return

  const thresholds = await prisma.threshold.findMany({
    where:    { isActive: true, actuator: { fk_mcu: mcuId } },
    orderBy:  { priority: "asc" },
    select: {
      id:             true,
      priority:       true,
      fk_sensor:      true,
      fk_actuator:    true,
      minValue:       true,
      maxValue:       true,
      minValueAction: true,
      maxValueAction: true,
    }
  })

  await publishToMCU(
    `irrigation/${mcu.irrigationField.FarmingUnit!.id}/${mcu.fk_irrigationField}/${mcuId}/thresholds`,
    {
      commandId:  `thresholds-${Date.now()}`,
      thresholds,
    },
    { retain: true }
  )

  console.log(`📤 Synced ${thresholds.length} thresholds to MCU ${mcu.name}`)
}
