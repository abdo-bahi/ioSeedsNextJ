import { z } from "zod";
import { protectedProc, publicProc, router } from "../trpc";
import { prisma } from "../../../prisma/lib/prisma";
import { MCUStatus, Prisma } from "../../../generated/prisma/client";
import crypto from "crypto";
import { publishToMCU } from "@/lib/mqtt-publish";
import { TRPCError } from "@trpc/server";
import { audit } from "../../lib/audit";
import { assertCan } from "@/lib/permissions";
import { meshCfg, meshTopic } from "@/lib/mesh-config";


const MCUStatusZ = z.enum(["ONLINE", "OFFLINE", "SLEEPING", "ERROR"]);

// Optional MAC address: validates format, normalizes to uppercase "AA:BB:CC:DD:EE:FF"
const macAddressZ = z
  .string()
  .trim()
  .regex(
    /^$|^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/,
    "Format d'adresse MAC invalide. Exemple : AA:BB:CC:DD:EE:FF"
  )
  .optional()
  .transform((v) => (v ? v.toUpperCase().replace(/-/g, ":") : undefined));

export const mcuRouter = router({
  // ── Get all MCUs for a field ────────────────────────────────────
  getAllMcus: publicProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .query(async ({ input }) => {
      const mcus = await prisma.mCU.findMany({
        where: { fk_irrigationField: input.irrigationFieldId },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          name: true,
          isActive: true,
          status: true,
          lastSeenAt: true,
          sleepingTime: true,
          macAddress: true,
          autoControlledIrrigation: true,
          createdAt: true,
          fk_irrigationField: true,
          updatedAt: true,
          // mesh identity / config state
          meshId: true,
          isGateway: true,
          maxHops: true,
          configVersion: true,
          reportedConfigVersion: true,
          reportIntervalSec: true,
          // sensor + actuator counts
          _count: {
            select: {
              sensors: true,
              actuators: true,
            },
          },
          // include battery percent
          batteryPercent: true,
          // field's gateway meta config (for UI badge on gateway rows)
          irrigationField: {
            select: {
              gatewayMetaVersion: true,
              gatewayReportedMetaVersion: true,
              gatewayWifiSsid: true,
            },
          },
        },
      });

      // Attach field-level meta to each MCU for backward compatibility with UI
      return mcus.map((mcu) => ({
        ...mcu,
        metaVersion: mcu.irrigationField?.gatewayMetaVersion ?? 0,
        reportedMetaVersion: mcu.irrigationField?.gatewayReportedMetaVersion ?? null,
        wifiSsid: mcu.irrigationField?.gatewayWifiSsid ?? null,
      }));
    }),

  // ── Create ──────────────────────────────────────────────────────
  create: protectedProc
    .input(
      z.object({
        fk_irrigationField: z.string(),
        name: z.string().min(1),
        sleepingTime: z.number().min(5),
        macAddress: macAddressZ,
        autoControlledIrrigation: z.boolean().default(true),
        isActive: z.boolean().default(true),
        // Mesh: numeric ID flashed into the board (1..65534), unique per field.
        meshId: z.number().int().min(1).max(65534).optional(),
        // The field gateway is an MCU too: it bridges MQTT and has no meshId.
        isGateway: z.boolean().default(false),
        maxHops: z.number().int().min(1).max(8).default(4),
        reportIntervalSec: z.number().int().min(2).max(3600).default(10),
      })
    )
    .mutation(async ({ input, ctx }) => {
      await assertCan(ctx.user.id, "mcu", input.fk_irrigationField, "canCreate")

      // One field gateway per field: it owns the MQTT bridge and the hop limit.
      if (input.isGateway) {
        const existingGateway = await prisma.mCU.count({
          where: { fk_irrigationField: input.fk_irrigationField, isGateway: true },
        });
        if (existingGateway > 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Ce champ a déjà un MCU passerelle.",
          });
        }
      }

      // Auto-generate a secure apiKey — never ask user to provide it
      const apiKey = crypto.randomBytes(32).toString("hex");
      const apiKeyHash = crypto
        .createHash("sha256")
        .update(apiKey)
        .digest("hex");

      let mcu;
      try {
        mcu = await prisma.mCU.create({
          data: {
            ...input,
            // The field gateway has no mesh ID: it is not a mesh device.
            ...(input.isGateway ? { meshId: null } : {}),
            // A new node starts with a config the server wants it to hold.
            configVersion: 1,
            status: MCUStatus.OFFLINE, // ← always starts OFFLINE updated on connection
            apiKeyHash,
          },
        });
      } catch (e) {
        if ((e as { code?: string }).code === "P2002") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Ce meshId est déjà utilisé dans ce champ.",
          });
        }
        throw e;
      }

      await audit({
        tableName: "MCU",
        rowId: mcu.id,
        action: "INSERT",
        newValue: {
          name: mcu.name,
          sleepTime: mcu.sleepingTime,
          macAddress: input.macAddress ?? null,
          autoControlledIrrigation: input.autoControlledIrrigation,
          isActive: input.isActive,
          meshId: mcu.meshId,
        },
        fk_user: ctx.user.id,
      });

      // Return apiKey in plaintext ONCE — never stored, never retrievable again
      return { ...mcu, apiKey };
    }),

  // ── Update ──────────────────────────────────────────────────────
  update: protectedProc
    .input(
      z.object({
        id: z.string(),
        name: z.string().min(1).optional(),
        sleepingTime: z.number().min(5).optional(),
        macAddress: macAddressZ,
        autoControlledIrrigation: z.boolean().optional(),
        isActive: z.boolean().optional(),
        status: MCUStatusZ.optional(),
        fk_irrigationField: z.string(),
        // Mesh settings: interval changes bump configVersion and are pushed.
        meshId: z.number().int().min(1).max(65534).optional(),
        isGateway: z.boolean().optional(),
        maxHops: z.number().int().min(1).max(8).optional(),
        reportIntervalSec: z.number().int().min(2).max(3600).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input; 
       const prev = await prisma.mCU.findUnique({
          where: { id: id },
              include: {
                irrigationField: {
                  include: { FarmingUnit: true },
                },
              },
        })
  
        if (!prev) throw new TRPCError({ code: "NOT_FOUND" });

        // Permission is checked against the MCU's CURRENT field — moving a device
        // to another field can't grant yourself rights there.
        await assertCan(ctx.user.id, "mcu", prev.fk_irrigationField, "canUpdate");
  
        const farmId = prev.irrigationField.FarmingUnit!.id;
        const fieldId = prev.fk_irrigationField;
        const mcuId = prev.id;

        // A bound board must be unpaired before its numeric ID can change.
        if (data.meshId !== undefined && data.meshId !== prev.meshId && prev.macAddress) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Désappairez la carte (macAddress vide) avant de changer le meshId.",
          });
        }

        // One field gateway per field + auto-link IrrigationField.gatewayMcuId.
        if (data.isGateway === true && !prev.isGateway) {
          const existingGateway = await prisma.mCU.count({
            where: {
              fk_irrigationField: prev.fk_irrigationField,
              isGateway: true,
              NOT: { id: prev.id },
            },
          });
          if (existingGateway > 0) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Ce champ a déjà un MCU passerelle.",
            });
          }
          // Link this MCU as the field's gateway.
          await prisma.irrigationField.update({
            where: { id: fieldId },
            data: { gatewayMcuId: prev.id },
          });
        } else if (data.isGateway === false && prev.isGateway) {
          // Unlink if this was the gateway and is no longer.
          await prisma.irrigationField.update({
            where: { id: fieldId, gatewayMcuId: prev.id },
            data: { gatewayMcuId: null },
          });
        }

        // Interval is a node setting: bump the version so the node re-syncs.
        const meshChanged =
          data.reportIntervalSec !== undefined &&
          data.reportIntervalSec !== prev.reportIntervalSec;
        const meshIdChanged =
          data.meshId !== undefined && data.meshId !== prev.meshId;
        const maxHopsChanged =
          data.maxHops !== undefined && data.maxHops !== prev.maxHops;

        // ✅ Publish via worker HTTP (retained → MCU gets the latest config on boot)
        if (data.sleepingTime !== undefined || data.autoControlledIrrigation !== undefined)
        await publishToMCU(
          `irrigation/${farmId}/${fieldId}/${mcuId}/config`,
          {
            sleepingTime: input.sleepingTime ?? null,
            autoControlledIrrigation: input.autoControlledIrrigation  ?? null,
          },
          { retain: true }
        )  
      
      const updated = await prisma.mCU.update({
          where: { id },
          data: {
            ...data,
            // The field gateway has no mesh ID: it is not a mesh device.
            ...(data.isGateway === true ? { meshId: null } : {}),
            ...(meshChanged ? { configVersion: { increment: 1 } } : {}),
          },
        })

      // Mesh CONFIG downlink (never retained: a stale command must not replay).
      if ((meshChanged || meshIdChanged) && updated.meshId !== null) {
        const sensors = await prisma.sensor.findMany({
          where: { fk_mcu: updated.id, isActive: true, meshSensorId: { not: null } },
          orderBy: { meshSensorId: "asc" },
          select: {
            id: true,
            meshSensorId: true,
            meshPin: true,
            sensorType: { select: { meshDriver: true } },
          },
        });
        const actuators = await prisma.actuator.findMany({
          where: { fk_mcu: updated.id, isActive: true, meshActuatorId: { not: null } },
          orderBy: { meshActuatorId: "asc" },
          select: {
            id: true,
            meshActuatorId: true,
            meshPin: true,
          },
        });
        await publishToMCU(meshTopic(farmId, fieldId), {
          cmd: "config",
          id: updated.meshId,
          cfg: meshCfg(updated, sensors, actuators),
        });
      }

      // The gateway's hop limit is a retained field setting.
      if (updated.isGateway && maxHopsChanged) {
        await publishToMCU(
          meshTopic(farmId, fieldId),
          { cmd: "network", maxHops: updated.maxHops },
          { retain: true }
        );
      }

      await audit({
        tableName: "MCU",
        rowId: id,
        action: "UPDATE",
        oldValue: {
          name: prev.name,
          sleepTime: prev.sleepingTime,
          macAddress: prev.macAddress ?? null,
          autoControlledIrrigation: prev.autoControlledIrrigation,
          isActive: prev.isActive,
          meshId: prev.meshId,
        },
        newValue: {
          name: updated.name,
          sleepTime: updated.sleepingTime,
          macAddress: updated.macAddress ?? null,
          autoControlledIrrigation: updated.autoControlledIrrigation,
          isActive: updated.isActive,
          meshId: updated.meshId,
        },
        fk_user: ctx.user.id,
      })

      return updated
    }),

  // ── Delete ──────────────────────────────────────────────────────
  delete: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const old = await prisma.mCU.findUnique({
        where: { id: input.id },
        select: {
          name: true,
          sleepingTime: true,
          macAddress: true,
          autoControlledIrrigation: true,
          isActive: true,
          fk_irrigationField: true,
        },
      });

      if (!old) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "mcu", old.fk_irrigationField, "canDelete");

      const deleted = await prisma.mCU.delete({
        where: { id: input.id },
      });

      await audit({
        tableName: "MCU",
        rowId: input.id,
        action: "DELETE",
        oldValue: old ?? null,
        fk_user: ctx.user.id,
      });

      return deleted;
    }),

  // ── Update status only (called by MQTT worker on connect/disconnect) ──
  updateStatus: publicProc
    .input(
      z.object({
        id: z.string(),
        status: MCUStatusZ,
      })
    )
    .mutation(async ({ input }) => {
return prisma.mCU.update({
        where: { id: input.id },
        data: { status: input.status },
      });
    }),

  // ── Device connectivity log (paginated, date-filtered) ─────────
  getConnectionLog: publicProc
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(50).default(20),
        // "YYYY-MM-DD" — full local-day range
        from: z.string().optional(),
        to: z.string().optional(),
        deviceType: z.enum(["MCU", "SENSOR", "ACTUATOR"]).optional(),
      })
    )
    .query(async ({ input }) => {
      const { page, pageSize, from, to, deviceType } = input;
      const where: Prisma.DeviceConnectionLogWhereInput = {};
      if (deviceType) where.deviceType = deviceType;
      if (from || to) {
        where.dateTime = {};
        if (from) where.dateTime.gte = new Date(`${from}T00:00:00.000`);
        if (to) where.dateTime.lte = new Date(`${to}T23:59:59.999`);
      }

      const [total, items] = await prisma.$transaction([
        prisma.deviceConnectionLog.count({ where }),
        prisma.deviceConnectionLog.findMany({
          where,
          orderBy: { dateTime: "desc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);

      return {
        items,
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize),
      };
    }),

  regenerateApiKey: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const mcu = await prisma.mCU.findUnique({
        where: { id: input.id },
        select: { fk_irrigationField: true },
      });

      if (!mcu) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "mcu", mcu.fk_irrigationField, "canUpdate");

      const rawApiKey = crypto.randomBytes(32).toString("hex");
      const apiKeyHash = crypto
        .createHash("sha256")
        .update(rawApiKey)
        .digest("hex");

      await prisma.mCU.update({
        where: { id: input.id },
        data: { apiKeyHash },
      });

      await audit({
        tableName: "MCU",
        rowId: input.id,
        action: "UPDATE",
        oldValue: { apiKey: "••••••••" },
        newValue: { apiKeyRegenerated: true },
        fk_user: ctx.user.id,
      });

      return { apiKey: rawApiKey };
    }),
});
