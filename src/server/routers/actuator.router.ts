import { z } from "zod";
import { protectedProc, publicProc, router } from "../trpc";
import { prisma } from "../../../prisma/lib/prisma";
import { publishToMCU } from "@/lib/mqtt-publish";
import { notify } from "@/lib/notifications";
import { TRPCError } from "@trpc/server";
import { syncActuatorsToMCU, syncMeshConfigToMCU } from "./device-sync";
import { macAddressZ } from "./sensor.router";
import { audit } from "../../lib/audit";
import { assertCan } from "@/lib/permissions";

// Resolve the irrigation field an actuator lives on (via its MCU)
async function resolveActuatorField(fk_mcu: string | null | undefined): Promise<string> {
  if (!fk_mcu) return "";
  const mcu = await prisma.mCU.findUnique({
    where: { id: fk_mcu },
    select: { fk_irrigationField: true },
  });
  return mcu?.fk_irrigationField ?? "";
}

export const actuatorRouter = router({
  // ── Get all for a field (dashboard quick actions) ─────────────
  getAllByField: publicProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .query(async ({ input }) => {
      return prisma.actuator.findMany({
        where: {
          mcu: { fk_irrigationField: input.irrigationFieldId },
        },
        select: {
          id: true,
          name: true,
          targetState: true,
          toggleTimeLimit: true,
          toggleStartedAt: true,
          lastSeenAt: true,
          isActive: true,
          fk_mcu: true,
          meshActuatorId: true,
          meshPin: true,
          actuatorType: { select: { name: true } },
          actions: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { actionVal: true, createdAt: true },
          },
        },
        orderBy: { createdAt: "asc" },
      });
    }),

  // ── Get all for data table (with MCU filter) ──────────────────
  getAllByFieldFull: publicProc
    .input(
      z.object({
        irrigationFieldId: z.string(),
        mcuId: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const actuators = await prisma.actuator.findMany({
        where: {
          mcu: {
            fk_irrigationField: input.irrigationFieldId,
            ...(input.mcuId ? { id: input.mcuId } : {}),
          },
        },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          name: true,
          macAddress: true,
          latitude: true,
          longitude: true,
          targetState: true,
          toggleTimeLimit: true,
          toggleStartedAt: true,
          lastSeenAt: true,
          batteryPercent: true,
          isActive: true,
          fk_mcu: true,
          meshActuatorId: true,
          meshPin: true,
          mcu: {
            select: {
              id: true,
              name: true,
              status: true,
              fk_irrigationField: true,
              irrigationField: { select: { name: true } },
            },
          },
          fk_actuatorType: true,
          actuatorType: { select: { name: true } },
          actions: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { actionVal: true, createdAt: true },
          },
        },
      });

      return actuators.map((a) => ({
        id: a.id,
        name: a.name,
        macAddress: a.macAddress,
        latitude: a.latitude,
        longitude: a.longitude,
        targetState: a.targetState,
        toggleTimeLimit: a.toggleTimeLimit,
        toggleStartedAt: a.toggleStartedAt,
        lastSeenAt: a.lastSeenAt,
        isActive: a.isActive,
        batteryPercent: a.batteryPercent,
        fk_mcu: a.fk_mcu,
        meshActuatorId: a.meshActuatorId ?? null,
        meshPin: a.meshPin ?? null,
        mcuName: a.mcu?.name ?? "—",
        mcuStatus: a.mcu?.status ?? "OFFLINE",
        fieldName: a.mcu?.irrigationField?.name ?? "—",
        fk_irrigationField: a.mcu?.fk_irrigationField ?? "",
        actuatorType: a.fk_actuatorType ?? "—",
        lastAction: a.actions[0] ?? null,
      }));
    }),

  // ── Get actuator types ────────────────────────────────────────
  getTypes: publicProc.query(async () => {
    return prisma.actuatorType.findMany({
      select: { name: true, description: true },
    });
  }),

  // ── Toggle (dashboard quick action) ──────────────────────────
  toggle: protectedProc
    .input(
      z.object({
        actuatorId: z.string(),
        newState: z.boolean(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Get full context for topic construction
      const actuator = await prisma.actuator.findUnique({
        where: { id: input.actuatorId },
        include: {
          mcu: {
            include: {
              irrigationField: {
                include: { FarmingUnit: true },
              },
            },
          },
        },
      });

      if (!actuator?.mcu) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "actuator", actuator.mcu.fk_irrigationField, "canToggle");

      const farmId = actuator.mcu.irrigationField.FarmingUnit!.id;
      const fieldId = actuator.mcu.fk_irrigationField;
      const mcuId = actuator.fk_mcu!;
      const meshId = actuator.mcu.meshId;

      // Mesh downlinks carry a 16-bit command id. Allocate the next one for this
      // MCU; each retry reuses it so the node does not execute the command twice.
      let meshCmdId: number | null = null;
      if (meshId !== null) {
        const last = await prisma.actions.findFirst({
          where: { actuator: { fk_mcu: mcuId }, meshCmdId: { not: null } },
          orderBy: { meshCmdId: "desc" },
          select: { meshCmdId: true },
        });
        meshCmdId = ((last?.meshCmdId ?? 0) + 1) % 65536;
      }

      // Create action record — this is the dashboard → MCU command,
      // initially WAITING until the MCU acknowledges it.
      const action = await prisma.actions.create({
        data: {
          actionVal: input.newState,
          sentAt: new Date(),
          fk_actuator: input.actuatorId,
          fk_user:     ctx.user.id,   // ← set = manual
          cmdStatus:   "WAITING",
          ...(meshCmdId !== null ? { meshCmdId, meshAttempts: 1 } : {}),
        },
      });

      // Update targetState optimistically — opening always restarts the countdown
      await prisma.actuator.update({
        where: { id: input.actuatorId },
        data: {
          targetState:     input.newState,
          toggleStartedAt: input.newState ? new Date() : null,
        },
      });

      // ✅ Publish via worker HTTP
      if (meshId !== null && meshCmdId !== null) {
        // ESP-NOW mesh: gateway forwards it to the node. Never retained — a
        // retained command would re-run after a gateway reboot.
        await publishToMCU(`irrigation/${farmId}/${fieldId}/mesh/down`, {
          cmd: "command",
          id: meshId,
          actuatorId: actuator.meshActuatorId ?? 0,
          cmdId: meshCmdId,
          action: input.newState ? 1 : 0,
        });
      } else {
        // Direct MQTT node: retained → broker keeps the latest state.
        await publishToMCU(
          `irrigation/${farmId}/${fieldId}/${mcuId}/actuator/${input.actuatorId}/cmd`,
          {
            commandId: action.id,
            actuatorId: input.actuatorId,
            targetState: input.newState,
          },
          { retain: true }
        );
      }

      await notify({
        type:        "ACTUATOR_MANUAL",
        title:       "👤 Action manuelle",
        message:     `${actuator.name} ${input.newState ? "ouvert" : "fermé"} manuellement`,
        fk_actuator: input.actuatorId,
        fieldId:     actuator.mcu.fk_irrigationField,
      });

      return action;
    }),

  // ── Create ────────────────────────────────────────────────────
  create: protectedProc
    .input(
      z.object({
        name: z.string().min(1),
        macAddress: macAddressZ,
        latitude: z.number(),
        longitude: z.number(),
        targetState: z.boolean().default(false),
        toggleTimeLimit: z.number().int().min(1).nullable().optional(),
        isActive: z.boolean().default(true),
        fk_mcu: z.string().optional(),
        fk_actuatorType: z.string().optional(),
        meshActuatorId: z.number().int().min(1).max(255).optional(),
        meshPin: z.number().int().min(0).max(48).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const fieldId = await resolveActuatorField(input.fk_mcu);
      await assertCan(ctx.user.id, "actuator", fieldId, "canCreate");

      // Auto-assign a free wire slot + default pin on the node.
      let meshActuatorId = input.meshActuatorId;
      let meshPin = input.meshPin;
      if (input.fk_mcu) {
        if (meshActuatorId === undefined) {
          const last = await prisma.actuator.findFirst({
            where: { fk_mcu: input.fk_mcu, meshActuatorId: { not: null } },
            orderBy: { meshActuatorId: "desc" },
            select: { meshActuatorId: true },
          });
          const next = (last?.meshActuatorId ?? 0) + 1;
          if (next > 255) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Ce MCU a déjà 255 actionneurs mesh." });
          }
          meshActuatorId = next;
        }
        if (meshPin === undefined) meshPin = 25;
      }

      const created = await prisma.actuator.create({
        data: {
          ...input,
          ...(meshActuatorId !== undefined ? { meshActuatorId } : {}),
          ...(meshPin !== undefined ? { meshPin } : {}),
        },
      });

      await audit({
        tableName: "Actuator",
        rowId: created.id,
        action: "INSERT",
        newValue: {
          name: created.name,
          isActive: created.isActive,
          fk_mcu: created.fk_mcu ?? null,
          actuatorType: created.fk_actuatorType ?? null,
          targetState: created.targetState,
          meshActuatorId: created.meshActuatorId ?? null,
          meshPin: created.meshPin ?? null,
        },
        fk_user: ctx.user.id,
      });

      // Publish the refreshed actuator list to the MCU (retained)
      if (created.fk_mcu) {
        await syncActuatorsToMCU(created.fk_mcu);
        if (created.meshActuatorId !== null) await syncMeshConfigToMCU(created.fk_mcu);
      }

      return created;
    }),

  // ── Update ────────────────────────────────────────────────────
  update: protectedProc
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        macAddress: macAddressZ,
        latitude: z.number().optional(),
        longitude: z.number().optional(),
        targetState: z.boolean().optional(),
        toggleTimeLimit: z.number().int().min(1).nullable().optional(),
        isActive: z.boolean().optional(),
        fk_mcu: z.string().optional(),
        fk_actuatorType: z.string().optional(),
        meshActuatorId: z.number().int().min(1).max(255).optional(),
        meshPin: z.number().int().min(0).max(48).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input;

      const prev = await prisma.actuator.findUnique({
        where: { id },
        select: {
          fk_mcu: true,
          name: true,
          macAddress: true,
          latitude: true,
          longitude: true,
          isActive: true,
          targetState: true,
          toggleTimeLimit: true,
          fk_actuatorType: true,
          meshActuatorId: true,
          meshPin: true,
        },
      });

      // Permission is checked against the actuator's CURRENT MCU field
      const fieldId = await resolveActuatorField(prev?.fk_mcu);
      await assertCan(ctx.user.id, "actuator", fieldId, "canUpdate");

      const movingMcu = data.fk_mcu !== undefined && data.fk_mcu !== prev?.fk_mcu;

      let meshActuatorId = data.meshActuatorId;
      let meshPin = data.meshPin;
      if (movingMcu && data.fk_mcu) {
        if (meshActuatorId === undefined) {
          const last = await prisma.actuator.findFirst({
            where: { fk_mcu: data.fk_mcu, meshActuatorId: { not: null } },
            orderBy: { meshActuatorId: "desc" },
            select: { meshActuatorId: true },
          });
          meshActuatorId = (last?.meshActuatorId ?? 0) + 1;
          if (meshActuatorId > 255) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Ce MCU a déjà 255 actionneurs mesh." });
          }
        }
        if (meshPin === undefined && prev?.meshPin == null) meshPin = 25;
      }

      const updated = await prisma.actuator.update({
        where: { id },
        data: {
          ...data,
          ...(meshActuatorId !== undefined ? { meshActuatorId } : {}),
          ...(meshPin !== undefined ? { meshPin } : {}),
        },
      });

      await audit({
        tableName: "Actuator",
        rowId: id,
        action: "UPDATE",
        oldValue: prev ?? null,
        newValue: {
          name: updated.name,
          macAddress: updated.macAddress ?? null,
          latitude: updated.latitude ?? null,
          longitude: updated.longitude ?? null,
          isActive: updated.isActive,
          targetState: updated.targetState,
          toggleTimeLimit: updated.toggleTimeLimit ?? null,
          fk_mcu: updated.fk_mcu ?? null,
          actuatorType: updated.fk_actuatorType ?? null,
          meshActuatorId: updated.meshActuatorId ?? null,
          meshPin: updated.meshPin ?? null,
        },
        fk_user: ctx.user.id,
      });

      // Refresh both the old MCU (device moved away) and the new one
      const mcus = new Set<string>();
      if (prev?.fk_mcu) mcus.add(prev.fk_mcu);
      if (updated.fk_mcu) mcus.add(updated.fk_mcu);
      await Promise.all([...mcus].map((m) => syncActuatorsToMCU(m)));

      // The node only needs a new CONFIG when its actuator wiring/IDs changed.
      const meshChanged =
        data.meshActuatorId !== undefined ||
        data.meshPin !== undefined ||
        data.isActive !== undefined ||
        movingMcu ||
        (data.fk_actuatorType !== undefined &&
          data.fk_actuatorType !== prev?.fk_actuatorType);
      if (meshChanged) {
        await Promise.all([...mcus].map((m) => syncMeshConfigToMCU(m)));
      }

      return updated;
    }),

  // ── Delete ────────────────────────────────────────────────────
  delete: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const prev = await prisma.actuator.findUnique({
        where: { id: input.id },
        select: {
          fk_mcu: true,
          name: true,
          macAddress: true,
          isActive: true,
          targetState: true,
          fk_actuatorType: true,
        },
      });

      const fieldId = await resolveActuatorField(prev?.fk_mcu);
      await assertCan(ctx.user.id, "actuator", fieldId, "canDelete");

      await prisma.actuator.delete({ where: { id: input.id } });

      await audit({
        tableName: "Actuator",
        rowId: input.id,
        action: "DELETE",
        oldValue: prev ?? null,
        fk_user: ctx.user.id,
      });

      if (prev?.fk_mcu) {
        await syncActuatorsToMCU(prev.fk_mcu);
        await syncMeshConfigToMCU(prev.fk_mcu);
      }
    }),
});
