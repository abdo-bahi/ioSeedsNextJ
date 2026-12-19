// src/server/routers/irrigationField.router.ts
import { z } from "zod"
import { protectedProc, publicProc, router } from "../trpc"
import { prisma } from "../../../prisma/lib/prisma"
import { audit } from "../../lib/audit"
import { assertCan, assertCanOnFarm } from "@/lib/permissions"
import { publishToMCU } from "@/lib/mqtt-publish"
import { meshTopic } from "@/lib/mesh-config"
import { gatewayBrokerConfig, sealGatewayMeta } from "@/lib/gateway-meta"
import { TRPCError } from "@trpc/server"

export const irrigationFieldRouter = router({
  getAllByFarm: publicProc
  .input(z.object({ farmId: z.string() }))
  .query(async ({ input }) => {
    const fields = await prisma.irrigationField.findMany({
      where:   { fk_FarmingUnit: input.farmId },
      orderBy: { createdAt: "asc" },
      select: {
        id:        true,
        name:      true,
        crop:      true,
        surface:   true,
        latitude:  true,
        longitude: true,
        isActive:  true,
        pairingMaxSeconds: true,
        fk_FarmingUnit:  true,
        // Gateway meta config
        gatewayWifiSsid: true,
        gatewayMetaVersion: true,
        gatewayReportedMetaVersion: true,
        mcu: {                              
          select: {
            id: true,                      
            sensors: {
              where:  { fk_sensorType: "soil_moisture", isActive: true },
              select: {
                environmentData: {
                  orderBy: { createdAt: "desc" },
                  take:    1,
                  select:  { value: true }
                }
              }
            }
          }
        }
      }
    })

    return fields.map(f => {
      const mcuCount = f.mcu.length

      const moistureValues = f.mcu
        .flatMap(m => m.sensors)
        .flatMap(s => s.environmentData)
        .map(e => e.value)

      const avgMoisture = moistureValues.length
        ? Math.round(
            moistureValues.reduce((a, b) => a + b, 0) / moistureValues.length * 10
          ) / 10
        : null

      return {
        id:          f.id,
        name:        f.name,
        crop:        f.crop,
        surface:     f.surface,
        latitude:    f.latitude,
        longitude:   f.longitude,
        isActive:    f.isActive,
        pairingMaxSeconds: f.pairingMaxSeconds,
        fk_FarmingUnit:  f.fk_FarmingUnit,
        mcuCount,
        avgMoisture,
        // Gateway meta config
        gatewayWifiSsid: f.gatewayWifiSsid,
        gatewayMetaVersion: f.gatewayMetaVersion,
        gatewayReportedMetaVersion: f.gatewayReportedMetaVersion,
      }
    })
  }),
    create: protectedProc
    .input(z.object({
      farmId:    z.string(),
      name:      z.string().min(1),
      crop:      z.string().optional(),   // ← fixed
      surface:   z.number().min(1).optional(),   // ← fixed — string
      latitude:  z.number(),
      longitude: z.number(),
      pairingMaxSeconds: z.number().int().min(60).max(1800).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      // A new field doesn't exist yet — permission is checked against the
      // farm: the user must hold canCreate somewhere on that farm (or be admin).
      await assertCanOnFarm(ctx.user.id, "irrigationField", input.farmId, "canCreate")

      const field = await prisma.irrigationField.create({
        data: {
          name:           input.name,
          crop:           input.crop,
          surface:        input.surface,
          latitude:       input.latitude,
          longitude:      input.longitude,
          isActive:       true,
          ...(input.pairingMaxSeconds !== undefined
            ? { pairingMaxSeconds: input.pairingMaxSeconds }
            : {}),
          fk_FarmingUnit: input.farmId,
        }
      })

      await audit({
        tableName: "IrrigationField",
        rowId: field.id,
        action: "INSERT",
        newValue: {
          name:       field.name,
          crop:       field.crop ?? null,
          surface:    field.surface ?? null,
          latitude:   field.latitude,
          longitude:  field.longitude,
          isActive:   field.isActive,
        },
        fk_user: ctx.user.id,
      })

      return field
    }),

  update: protectedProc
    .input(z.object({
      id:        z.string(),
      name:      z.string().min(1).optional(),
      crop:      z.string().optional(),   // ← fixed
      surface:   z.number().min(1).optional(),   // ← fixed
      latitude:  z.number().optional(),
      longitude: z.number().optional(),
      isActive:  z.boolean().optional(),
      pairingMaxSeconds: z.number().int().min(60).max(1800).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input

      await assertCan(ctx.user.id, "irrigationField", id, "canUpdate")

      const old = await prisma.irrigationField.findUnique({
        where: { id },
        select: {
          name: true, crop: true, surface: true,
          latitude: true, longitude: true, isActive: true,
        },
      })

      const field = await prisma.irrigationField.update({
        where: { id },
        data,
      })

      await audit({
        tableName: "IrrigationField",
        rowId: id,
        action: "UPDATE",
        oldValue: old ?? null,
        newValue: {
          name:       field.name,
          crop:       field.crop ?? null,
          surface:    field.surface ?? null,
          latitude:   field.latitude,
          longitude:  field.longitude,
          isActive:   field.isActive,
        },
        fk_user: ctx.user.id,
      })

      return field
    }),

  delete: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      await assertCan(ctx.user.id, "irrigationField", input.id, "canDelete")

      const old = await prisma.irrigationField.findUnique({
        where: { id: input.id },
        select: {
          name: true, crop: true, surface: true, isActive: true,
        },
      })

      const deleted = await prisma.irrigationField.delete({
        where: { id: input.id }
      })

      await audit({
        tableName: "IrrigationField",
        rowId: input.id,
        action: "DELETE",
        oldValue: old ?? null,
        fk_user: ctx.user.id,
      })

      return deleted
    }),

  // ── Push encrypted gateway meta config ──────────────────────────
  // Sends the stored Wi-Fi + env broker settings as an AES-256-GCM blob on the
  // gateway's mesh/down topic. Not retained: secrets must not sit on the broker.
  pushGatewayMeta: protectedProc
    .input(z.object({ fieldId: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const field = await prisma.irrigationField.findUnique({
        where: { id: input.fieldId },
        include: {
          FarmingUnit: true,
          gatewayMcu: { select: { id: true, apiKeyHash: true } },
        },
      });
      if (!field) throw new TRPCError({ code: "NOT_FOUND" });

      await assertCan(ctx.user.id, "irrigationField", field.id, "canUpdate");

      if (!field.gatewayMcu) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Ce champ n'a pas de MCU passerelle assigné.",
        });
      }
      if (!field.gatewayWifiSsid) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Renseignez le SSID Wi-Fi de la passerelle avant l'envoi.",
        });
      }

      const farmId = field.FarmingUnit?.id;
      if (!farmId) throw new TRPCError({ code: "BAD_REQUEST" });

      const broker = gatewayBrokerConfig();
      if (!broker.mqttHost) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "MQTT_GATEWAY_HOST / MQTT_BROKER_URL n'est pas configuré.",
        });
      }

      // Version is the replay counter: the gateway rejects anything <= its own.
      const bumped = await prisma.irrigationField.update({
        where: { id: field.id },
        data: { gatewayMetaVersion: { increment: 1 } },
        select: { gatewayMetaVersion: true },
      });

      const sealed = sealGatewayMeta(field.gatewayMcu.apiKeyHash, bumped.gatewayMetaVersion, {
        farmId,
        fieldId: field.id,
        wifiSsid: field.gatewayWifiSsid,
        wifiPassword: field.gatewayWifiPassword ?? "",
        ...broker,
      });

      await publishToMCU(
        meshTopic(farmId, field.id),
        { cmd: "meta", ...sealed },
        { retain: false }
      );

      await audit({
        tableName: "IrrigationField",
        rowId: field.id,
        action: "UPDATE",
        newValue: { gatewayMetaVersion: bumped.gatewayMetaVersion, gatewayWifiSsid: field.gatewayWifiSsid },
        fk_user: ctx.user.id,
      });

      return { gatewayMetaVersion: bumped.gatewayMetaVersion };
    }),

  // ── Update gateway Wi-Fi (stored on field, not MCU) ────────────────
  updateGatewayWifi: protectedProc
    .input(z.object({
      fieldId: z.string(),
      wifiSsid: z.string().trim().min(1).max(32).optional(),
      wifiPassword: z.string().max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { fieldId, wifiSsid, wifiPassword } = input;

      await assertCan(ctx.user.id, "irrigationField", fieldId, "canUpdate");

      const field = await prisma.irrigationField.update({
        where: { id: fieldId },
        data: {
          ...(wifiSsid !== undefined ? { gatewayWifiSsid: wifiSsid } : {}),
          ...(wifiPassword !== undefined ? { gatewayWifiPassword: wifiPassword } : {}),
        },
        select: { id: true, gatewayWifiSsid: true },
      });

      await audit({
        tableName: "IrrigationField",
        rowId: fieldId,
        action: "UPDATE",
        newValue: { gatewayWifiSsid: field.gatewayWifiSsid },
        fk_user: ctx.user.id,
      });

      return field;
    }),

})