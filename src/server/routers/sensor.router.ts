import { z } from "zod";
import { protectedProc, publicProc, router } from "../trpc";
import { TRPCError } from "@trpc/server";
import { prisma } from "../../../prisma/lib/prisma";
import { syncMeshConfigToMCU, syncSensorsToMCU } from "./device-sync";
import { resolveSensorValue } from "@/lib/sensor-conversion";
import { audit } from "../../lib/audit";
import { assertCan } from "@/lib/permissions";

// Resolve the irrigation field a sensor lives on (via its MCU)
async function resolveSensorField(fk_mcu: string | null | undefined): Promise<string> {
  if (!fk_mcu) return "";
  const mcu = await prisma.mCU.findUnique({
    where: { id: fk_mcu },
    select: { fk_irrigationField: true },
  });
  return mcu?.fk_irrigationField ?? "";
}

// Next free wire slot on a node (1..255). The node reports this short ID.
async function nextMeshSensorId(fk_mcu: string): Promise<number> {
  const last = await prisma.sensor.findFirst({
    where: { fk_mcu, meshSensorId: { not: null } },
    orderBy: { meshSensorId: "desc" },
    select: { meshSensorId: true },
  });
  const next = (last?.meshSensorId ?? 0) + 1;
  if (next > 255) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Ce MCU a déjà 255 capteurs mesh.",
    });
  }
  return next;
}

// Default GPIO per driver: DHT data lines use 22 in the reference sketches,
// analog probes use 32. The user can override it in the sensor form.
async function defaultMeshPin(fk_sensorType: string | undefined): Promise<number> {
  if (!fk_sensorType) return 32;
  const type = await prisma.sensorType.findUnique({
    where: { name: fk_sensorType },
    select: { meshDriver: true },
  });
  return type?.meshDriver === "DHT_TEMP" || type?.meshDriver === "DHT_HUMIDITY"
    ? 22
    : 32;
}

// Optional MAC address: validates format, normalizes to uppercase "AA:BB:CC:DD:EE:FF"
export const macAddressZ = z
  .string()
  .trim()
  .regex(
    /^$|^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/,
    "Format d'adresse MAC invalide. Exemple : AA:BB:CC:DD:EE:FF"
  )
  .optional()
  .transform((v) => (v ? v.toUpperCase().replace(/-/g, ":") : undefined));

export const sensorRouter = router({
  getLatestPerField: publicProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .query(async ({ input }) => {
      // get all sensors for this field
      const sensors = await prisma.sensor.findMany({
        where: {
          isActive: true,
          mcu: {
            fk_irrigationField: input.irrigationFieldId,
            isActive: true,
          },
        },
        select: {
          id: true,
          fk_sensorType: true,
          unit: true,
          rowValueConversion: true,
          minAnalogue: true,
          maxAnalogue: true,
          minToConvertValue: true,
          maxToConvertValue: true,
          environmentData: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { value: true, rawValue: true, createdAt: true },
          },
        },
      });
      //in case the sensors where empty
      if (!sensors || sensors.length === 0) {
        return [
          {
            sensorType: "example",
            average: 0,
            unit: "%",
            sensorCount: 1,
            lastReadAt: null,
          },
        ];
      }
      // Step 2 — group by sensorType and average the latest values
      const grouped: Record<
        string,
        {
          sensorType: string;
          average: number;
          unit: string | null;
          sensorCount: number;
          lastReadAt: Date | null;
        }
      > = {};

      for (const sensor of sensors) {
        const type = sensor.fk_sensorType ?? "unknown";
        const reading = sensor.environmentData[0]; // latest only

        if (!reading) continue; // skip sensors with no data

        if (!grouped[type]) {
          grouped[type] = {
            sensorType: type,
            average: 0,
            unit: sensor.unit,
            sensorCount: 0,
            lastReadAt: null,
          };
        }

        // Apply the sensor's analogue calibration (raw span → converted span)
        const display = resolveSensorValue(reading, sensor);

        // Running sum — divide at the end
        grouped[type].average += display ?? 0;
        grouped[type].sensorCount += 1;

        // Track most recent reading across all sensors of this type
        if (
          !grouped[type].lastReadAt ||
          reading.createdAt > grouped[type].lastReadAt!
        ) {
          grouped[type].lastReadAt = reading.createdAt;
        }
      }

      // Step 3 — convert sum to average and return as array
      return Object.values(grouped).map((g) => ({
        ...g,
        average: Math.round((g.average / g.sensorCount) * 10) / 10, // 1 decimal
      }));
    }),

  // ── Get all sensors for a field (with optional MCU filter) ────
  getAllByField: publicProc
    .input(
      z.object({
        irrigationFieldId: z.string(),
        mcuId: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const sensors = await prisma.sensor.findMany({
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
          minAnalogue: true,
          maxAnalogue: true,
          minToConvertValue: true,
          maxToConvertValue: true,
          rowValueConversion: true,
          isActive: true,
          lastSeenAt: true,
          batteryPercent: true,
          fk_mcu: true,
          mcu: {
            select: {
              name: true,
              fk_irrigationField: true,
              irrigationField: { select: { name: true } },
            },
          },
          fk_sensorType: true,
          unit: true,
          sensorType: { select: { name: true } },
          meshSensorId: true,
          meshPin: true,
          environmentData: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { value: true, rawValue: true, createdAt: true },
          },
        },
      });

      return sensors.map((s) => ({
        id: s.id,
        name: s.name,
        macAddress: s.macAddress,
        latitude: s.latitude,
        longitude: s.longitude,
        minAnalogue: s.minAnalogue,
        maxAnalogue: s.maxAnalogue,
        minToConvertValue: s.minToConvertValue,
        maxToConvertValue: s.maxToConvertValue,
        lastSeenAt: s.lastSeenAt,
        isActive: s.isActive,
        batteryPercent: s.batteryPercent,
        fk_mcu: s.fk_mcu,
        mcuName: s.mcu?.name ?? "—",
        fieldName: s.mcu?.irrigationField?.name ?? "—",
        sensorType: s.fk_sensorType ?? "—",
        unit: s.unit,
        rowValueConversion: s.rowValueConversion,
        meshSensorId: s.meshSensorId,
        meshPin: s.meshPin,
        lastReading: s.environmentData[0] ?? null,
      }));
    }),

  // ── Get all sensor types ───────────────────────────────────────
  getTypes: publicProc.query(async () => {
    return prisma.sensorType.findMany({
      select: { name: true, description: true, meshDriver: true },
    });
  }),

  // ── Create ────────────────────────────────────────────────────
  create: protectedProc
    .input(
      z.object({
        name: z.string().min(1),
        macAddress: macAddressZ,
        latitude: z.number(),
        longitude: z.number(),
        minAnalogue: z.number(),
        maxAnalogue: z.number(),
        minToConvertValue: z.number().default(0),
        maxToConvertValue: z.number().default(100),
        unit: z.string().max(5).default("%"),
        rowValueConversion: z.boolean().default(false),
        isActive: z.boolean().default(true),
        fk_mcu: z.string().optional(),
        fk_sensorType: z.string().optional(),
        // ESP-NOW report slot + hardware pin (0..48). Auto-assigned if omitted.
        meshSensorId: z.number().int().min(1).max(255).optional(),
        meshPin: z.number().int().min(0).max(48).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const fieldId = await resolveSensorField(input.fk_mcu);
      await assertCan(ctx.user.id, "sensor", fieldId, "canCreate");

      const meshSensorId =
        input.meshSensorId ??
        (input.fk_mcu ? await nextMeshSensorId(input.fk_mcu) : undefined);
      const meshPin =
        input.meshPin ??
        (meshSensorId !== undefined
          ? await defaultMeshPin(input.fk_sensorType)
          : undefined);

      const created = await prisma.sensor.create({
        data: {
          ...input,
          ...(meshSensorId !== undefined ? { meshSensorId } : {}),
          ...(meshPin !== undefined ? { meshPin } : {}),
        },
      });

      await audit({
        tableName: "Sensor",
        rowId: created.id,
        action: "INSERT",
        newValue: {
          name: created.name,
          isActive: created.isActive,
          fk_mcu: created.fk_mcu ?? null,
          sensorType: created.fk_sensorType ?? null,
          unit: created.unit,
        },
        fk_user: ctx.user.id,
      });

      // Publish the refreshed sensor list to the MCU (retained)
      if (created.fk_mcu) {
        await syncSensorsToMCU(created.fk_mcu);
        if (created.meshSensorId !== null) await syncMeshConfigToMCU(created.fk_mcu);
      }

      return created;
    }),

  getChartData: protectedProc
    .input(
      z.object({
        sensorId: z.string(),
        fromMinutes: z.number().default(60 * 24),
        startIso: z.string().optional(),
        toIso: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const hasWindow = Boolean(input.startIso || input.toIso);
      let from: Date;
      let to: Date;
      if (hasWindow) {
        from = input.startIso
          ? new Date(input.startIso)
          : new Date(Date.now() - input.fromMinutes * 60 * 1000);
        to = input.toIso ? new Date(input.toIso) : new Date();
      } else {
        from = new Date(Date.now() - input.fromMinutes * 60 * 1000);
        to = new Date();
      }
      if (to.getTime() <= from.getTime()) to = new Date(from.getTime() + 1);

      const readings = await prisma.environmentData.findMany({
        where: {
          fk_sensor: input.sensorId,
          createdAt: { gte: from, lte: to },
        },
        select: {
          value: true,
          rawValue: true,
          sensor: {
            select: {
              unit: true,
              rowValueConversion: true,
              minAnalogue: true,
              maxAnalogue: true,
              minToConvertValue: true,
              maxToConvertValue: true,
            },
          },
          createdAt: true,
        },
        orderBy: { createdAt: "asc" },
      });

      // ── Bucket by interval to avoid too many points ────────────
      const spanMs = to.getTime() - from.getTime();
      const d = 24 * 60 * 60 * 1000;
      const bucketMinutes =
        spanMs <= d
          ? 30 // 1 day    → 30min buckets
          : spanMs <= 7 * d
          ? 180 // 7 days   → 3h buckets
          : 720; // 30 days  → 12h buckets

      const buckets = new Map<
        string,
        { sum: number; count: number; unit: null | string }
      >();

      for (const r of readings) {
        const ms = r.createdAt.getTime();

        // Example:
        // 06:23 → bucket start = 06:00
        // 07:45 → bucket start = 06:00  (same bucket)
        // 09:10 → bucket start = 09:00  (next bucket)

        const bucket = new Date(
          Math.floor(ms / (bucketMinutes * 60 * 1000)) *
            (bucketMinutes * 60 * 1000)
        ).toISOString();

        if (!buckets.has(bucket)) {
          buckets.set(bucket, { sum: 0, count: 0, unit: r.sensor.unit });
        }
        const b = buckets.get(bucket)!;
        // Apply the sensor's analogue calibration (raw span → converted span)
        const display = resolveSensorValue(r, r.sensor) ?? 0;
        b.sum += display;
        b.count += 1;
      }

      return Array.from(buckets.entries()).map(([time, b]) => ({
        time,
        value: parseFloat((b.sum / b.count).toFixed(1)),
        unit: b.unit,
      }));
    }),

  // Get sensors for a field (for selector)
  getSensorsByField: protectedProc
    .input(z.object({ irrigationFieldId: z.string() }))
    .query(async ({ input }) => {
      return prisma.sensor.findMany({
        where: {
          isActive: true,
          mcu: { fk_irrigationField: input.irrigationFieldId },
        },
        select: {
          id: true,
          name: true,
          fk_sensorType: true,
        },
        orderBy: { name: "asc" },
      });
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
        minAnalogue: z.number().optional(),
        maxAnalogue: z.number().optional(),
        minToConvertValue: z.number().optional(),
        maxToConvertValue: z.number().optional(),
        unit: z.string().max(5).optional(),
        rowValueConversion: z.boolean().optional(),
        isActive: z.boolean().optional(),
        fk_mcu: z.string().optional(),
        fk_sensorType: z.string().optional(),
        meshSensorId: z.number().int().min(1).max(255).optional(),
        meshPin: z.number().int().min(0).max(48).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { id, ...data } = input;

      const prev = await prisma.sensor.findUnique({
        where: { id },
        select: {
          fk_mcu: true,
          name: true,
          macAddress: true,
          latitude: true,
          longitude: true,
          isActive: true,
          unit: true,
          fk_sensorType: true,
          meshSensorId: true,
          meshPin: true,
        },
      });

      // Permission is checked against the sensor's CURRENT MCU field
      const fieldId = await resolveSensorField(prev?.fk_mcu);
      await assertCan(ctx.user.id, "sensor", fieldId, "canUpdate");

      const movingMcu =
        data.fk_mcu !== undefined && data.fk_mcu !== prev?.fk_mcu;
      const meshSensorId =
        data.meshSensorId ??
        (movingMcu && data.fk_mcu
          ? await nextMeshSensorId(data.fk_mcu)
          : undefined);

      // Give a newly-meshed sensor a sensible pin when the caller did not send one.
      const effectiveType = data.fk_sensorType ?? prev?.fk_sensorType ?? undefined;
      const willHaveWireId = (data.meshSensorId ?? prev?.meshSensorId) != null;
      const meshPin =
        data.meshPin ??
        (willHaveWireId && prev?.meshPin == null
          ? await defaultMeshPin(effectiveType)
          : undefined);

      const updated = await prisma.sensor.update({
        where: { id },
        data: {
          ...data,
          ...(meshSensorId !== undefined ? { meshSensorId } : {}),
          ...(meshPin !== undefined ? { meshPin } : {}),
        },
      });

      await audit({
        tableName: "Sensor",
        rowId: id,
        action: "UPDATE",
        oldValue: prev ?? null,
        newValue: {
          name: updated.name,
          macAddress: updated.macAddress ?? null,
          latitude: updated.latitude ?? null,
          longitude: updated.longitude ?? null,
          isActive: updated.isActive,
          unit: updated.unit,
          fk_mcu: updated.fk_mcu ?? null,
          sensorType: updated.fk_sensorType ?? null,
        },
        fk_user: ctx.user.id,
      });

      // Refresh both the old MCU (device moved away) and the new one
      const mcus = new Set<string>();
      if (prev?.fk_mcu) mcus.add(prev.fk_mcu);
      if (updated.fk_mcu) mcus.add(updated.fk_mcu);
      await Promise.all([...mcus].map((m) => syncSensorsToMCU(m)));

      // The node only needs a new CONFIG when its sensor wiring/IDs changed.
      const meshChanged =
        data.meshSensorId !== undefined ||
        data.meshPin !== undefined ||
        data.isActive !== undefined ||
        movingMcu ||
        (data.fk_sensorType !== undefined &&
          data.fk_sensorType !== prev?.fk_sensorType);
      if (meshChanged) {
        await Promise.all([...mcus].map((m) => syncMeshConfigToMCU(m)));
      }

      return updated;
    }),

  // ── Delete ────────────────────────────────────────────────────
  delete: protectedProc
    .input(z.object({ id: z.string() }))
    .mutation(async ({ input, ctx }) => {
      const prev = await prisma.sensor.findUnique({
        where: { id: input.id },
        select: {
          fk_mcu: true,
          name: true,
          macAddress: true,
          isActive: true,
          unit: true,
          fk_sensorType: true,
        },
      });

      const fieldId = await resolveSensorField(prev?.fk_mcu);
      await assertCan(ctx.user.id, "sensor", fieldId, "canDelete");

      await prisma.sensor.delete({ where: { id: input.id } });

      await audit({
        tableName: "Sensor",
        rowId: input.id,
        action: "DELETE",
        oldValue: prev ?? null,
        fk_user: ctx.user.id,
      });

      if (prev?.fk_mcu) await syncSensorsToMCU(prev.fk_mcu);
      if (prev?.fk_mcu) await syncMeshConfigToMCU(prev.fk_mcu);
    }),
  getLastReading: publicProc
    .input(z.object({ sensorId: z.string() }))
    .query(async ({ input }) => {
      return prisma.environmentData.findFirst({
        where: { fk_sensor: input.sensorId },
        orderBy: { createdAt: "desc" },
        select: { value: true, rawValue: true, createdAt: true },
      });
    }),
});
