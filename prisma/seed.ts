import "dotenv/config"
import { auth } from "@/lib/auth"
import { prisma } from "./lib/prisma"

console.log("starting seeding .......")

const main = async () => {

  // ─── Wilayas ──────────────────────────────────────────────────
  await prisma.wilaya.createMany({
    data: [
      { code: "01", name: "Adrar" },
      { code: "02", name: "Chlef" },
      // ... all wilayas
      { code: "09", name: "Blida" },
      { code: "16", name: "Alger" },
    ],
    skipDuplicates: true,
  })
  console.log("✅ Wilayas seeded")

  // ─── Roles ────────────────────────────────────────────────────
  await prisma.role.createMany({
    data: [
      { name: "ADMIN" },
      { name: "OPERATOR" },
      { name: "FARMER" },
      { name: "VIEWER" },
    ],
    skipDuplicates: true,
  })
  console.log("✅ Roles seeded")

  // ─── Functionalities ──────────────────────────────────────────
  const allFunctionalities = [
    "irrigationField", "farmingUnit", "mcu", "sensor",
    "actuator", "thresholds", "schedules", "users", "auditLog",
  ]

  // Clean up stale functionality names from older seed runs
  await prisma.functionality.deleteMany({
    where: { NOT: { name: { in: allFunctionalities } } },
  })

  await prisma.functionality.createMany({
    data: allFunctionalities.map(name => ({ name })),
    skipDuplicates: true,
  })
  console.log("✅ Functionalities seeded")

  // ─── Role functionalities ──────────────────────────────────────
  // Rebuild the matrix each run so it always matches the presets below.
  await prisma.role_Functionality.deleteMany({})

  const allCrud = { canCreate: true, canRead: true, canUpdate: true, canDelete: true, canToggle: true }
  const readOnly = { canCreate: false, canRead: true, canUpdate: false, canDelete: false, canToggle: false }
  const operate = { canCreate: true, canRead: true, canUpdate: true, canDelete: false, canToggle: true }

  const rolePresets: Record<string, Record<string, typeof readOnly>> = {
    ADMIN: Object.fromEntries(allFunctionalities.map(f => [f, allCrud])),
    FARMER: Object.fromEntries(
      allFunctionalities
        .filter(f => !["users", "auditLog"].includes(f))
        .map(f => [f, allCrud])
    ),
    OPERATOR: {
      ...Object.fromEntries(
        ["irrigationField", "mcu", "sensor", "actuator", "thresholds", "schedules"].map(f => [f, operate])
      ),
      farmingUnit: readOnly,
      users:       readOnly,
      auditLog:    readOnly,
    },
    VIEWER: Object.fromEntries(allFunctionalities.map(f => [f, readOnly])),
  }

  for (const [role, funcs] of Object.entries(rolePresets)) {
    await prisma.role_Functionality.createMany({
      data: Object.entries(funcs).map(([functionality, perms]) => ({
        fk_role: role,
        fk_functionality: functionality,
        canCreate: perms.canCreate,
        canRead: perms.canRead,
        canUpdate: perms.canUpdate,
        canDelete: perms.canDelete,
        canToggle: perms.canToggle,
      })),
      skipDuplicates: true,
    })
  }
  console.log("✅ Role functionalities seeded")

  // ─── SensorTypes + ActuatorTypes ──────────────────────────────
  await prisma.sensorType.createMany({
    data: [
      { name: "soil_moisture", description: "Soil moisture sensor (%)", meshDriver: "ANALOG" },
      { name: "temperature",   description: "Temperature sensor (°C)",  meshDriver: "DHT_TEMP" },
      { name: "humidity",      description: "Air humidity sensor (%)",  meshDriver: "DHT_HUMIDITY" },
      { name: "flow_rate",     description: "Water flow rate (L/min)",  meshDriver: "ANALOG" },
    ],
    skipDuplicates: true,
  })
  await prisma.actuatorType.createMany({
    data: [
      { name: "drip_valve", description: "Drip irrigation valve", isForIrrigation: true },
      { name: "sprinkler",  description: "Sprinkler head",        isForIrrigation: true },
      { name: "pump",       description: "Water pump",            isForIrrigation: true },
    ],
    skipDuplicates: true,
  })
  console.log("✅ SensorTypes + ActuatorTypes seeded")

  // ─── Admin user ────────────────────────────────────────────────
  const blida = await prisma.wilaya.findUnique({ where: { code: "09" } })
    if (!blida) { console.error("❌ Blida not found"); return }

    const result = await auth.api.signUpEmail({
      body: {
        email: "admin@ioseeds.dz",
        password: "ioseed2026",
        name: "admin",
      }
    }).catch(e => {
      console.log('**** error : ', e);
    })
    console.log('**** result : ', result);
      
    let admin = await prisma.user.update(
      {
        where: {
          email:     "admin@ioseeds.dz",
        },
        data: { fk_wilaya: blida.id, role: "admin" },
      }
    )
    console.log("✅ Admin created:", admin.email);
  // ─── Farm ──────────────────────────────────────────────────────
  const farm = await prisma.farmingUnit.upsert({
    where: { fk_owner_name: { fk_owner: admin.id, name: "IOSeeds Farm" } },
    update: {},
    create: {
      name:        "IOSeeds Farm",
      address:     "Route de Blida, Blida",
      description: "Main test farm",
      isActive:    true,
      fk_wilaya:   blida.id,
      fk_owner:    admin.id,
    },
  })
  console.log("✅ Farm seeded:", farm.name)

  admin = await prisma.user.update({
    where: { email: "admin@ioseeds.dz" },
    data:  { fk_farm: farm.id },
  })
  console.log("✅ Admin linked to farm:", farm.name)

  // ─── Fields ────────────────────────────────────────────────────
  // ✅ Create ALL fields first, THEN query them
  await prisma.irrigationField.upsert({
    where: { fk_FarmingUnit_name: { fk_FarmingUnit: farm.id, name: "Parcelle A" } },
    update: {},
    create: { name: "Parcelle A", latitude: 36.4703, longitude: 2.8277, isActive: true, fk_FarmingUnit: farm.id },
  })
  await prisma.irrigationField.upsert({
    where: { fk_FarmingUnit_name: { fk_FarmingUnit: farm.id, name: "Parcelle B" } },
    update: {},
    create: { name: "Parcelle B", latitude: 36.4710, longitude: 2.8290, isActive: true, fk_FarmingUnit: farm.id },
  })
  await prisma.irrigationField.upsert({
    where: { fk_FarmingUnit_name: { fk_FarmingUnit: farm.id, name: "Parcelle C" } },
    update: {},
    create: { name: "Parcelle C", latitude: 36.4720, longitude: 2.8310, isActive: false, fk_FarmingUnit: farm.id },
  })
  console.log("✅ Fields seeded: Parcelle A, B, C")

  // ─── Now safely fetch all three ───────────────────────────────
  // ✅ Outside the loop — all fields exist now
  const parcelleA = await prisma.irrigationField.findFirst({
    where: { name: "Parcelle A", fk_FarmingUnit: farm.id }
  })
  const parcelleB = await prisma.irrigationField.findFirst({
    where: { name: "Parcelle B", fk_FarmingUnit: farm.id }
  })
  const parcelleC = await prisma.irrigationField.findFirst({
    where: { name: "Parcelle C", fk_FarmingUnit: farm.id }
  })

  if (!parcelleA || !parcelleB || !parcelleC) {
    console.error("❌ Fields not found after seeding")
    return
  }

  // ─── MCUs ──────────────────────────────────────────────────────
  const mcuA = await prisma.mCU.upsert({
    where: { fk_irrigationField_name: { fk_irrigationField: parcelleA.id, name: "MCU-A1" } },
    update: {},
    create: {
      name: "MCU-A1",
      sleepingTime: 30, macAddress: "AA:BB:CC:DD:EE:01",
      autoControlledIrrigation: true, isActive: true,
      apiKeyHash: "demo-api-key-hash-a1", status: "ONLINE",
      meshId: 1, reportIntervalSec: 10,
      fk_irrigationField: parcelleA.id,
    },
  })
  const mcuB = await prisma.mCU.upsert({
    where: { fk_irrigationField_name: { fk_irrigationField: parcelleB.id, name: "MCU-B1" } },
    update: {},
    create: {
      name: "MCU-B1",
      sleepingTime: 60, macAddress: "AA:BB:CC:DD:EE:02",
      autoControlledIrrigation: false, isActive: true,
      apiKeyHash: "demo-api-key-hash-b1", status: "SLEEPING",
      meshId: 2, reportIntervalSec: 30,
      fk_irrigationField: parcelleB.id,
    },
  })
  const mcuC = await prisma.mCU.upsert({
    where: { fk_irrigationField_name: { fk_irrigationField: parcelleC.id, name: "MCU-C1" } },
    update: {},
    create: {
      name: "MCU-C1",
      sleepingTime: 45, macAddress: "AA:BB:CC:DD:EE:03",
      autoControlledIrrigation: true, isActive: false,
      apiKeyHash: "demo-api-key-hash-c1", status: "OFFLINE",
      meshId: 3, reportIntervalSec: 60,
      fk_irrigationField: parcelleC.id,
    },
  })
  console.log("✅ MCUs seeded")

  // ─── Sensors ───────────────────────────────────────────────────
  const sensorA1 = await prisma.sensor.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuA.id, name: "Sensor-A1-Moisture" } },
    update: {},
    create: {
      name: "Sensor-A1-Moisture", macAddress: "AA:BB:CC:DD:EE:11",
      latitude: 36.4703, longitude: 2.8277,
      minAnalogue: 0, maxAnalogue: 1023, minToConvertValue: 0, maxToConvertValue: 100, isActive: true,
      unit: "%", rowValueConversion: true,
      meshSensorId: 1, meshPin: 32,
      fk_mcu: mcuA.id, fk_sensorType: "soil_moisture",
    },
  })
  await prisma.sensor.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuA.id, name: "Sensor-A1-Temp" } },
    update: {},
    create: {
      name: "Sensor-A1-Temp", macAddress: "AA:BB:CC:DD:EE:12",
      latitude: 36.4704, longitude: 2.8278,
      minAnalogue: 0, maxAnalogue: 1023, minToConvertValue: 0, maxToConvertValue: 60, isActive: true,
      unit: "°C", rowValueConversion: true,
      meshSensorId: 2, meshPin: 22,
      fk_mcu: mcuA.id, fk_sensorType: "temperature",
    },
  })
  await prisma.sensor.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuB.id, name: "Sensor-B1-Moisture" } },
    update: {},
    create: {
      name: "Sensor-B1-Moisture", macAddress: "AA:BB:CC:DD:EE:13",
      latitude: 36.4710, longitude: 2.8290,
      minAnalogue: 0, maxAnalogue: 1023, minToConvertValue: 0, maxToConvertValue: 100, isActive: true,
      unit: "%", rowValueConversion: true,
      meshSensorId: 1, meshPin: 32,
      fk_mcu: mcuB.id, fk_sensorType: "soil_moisture",
    },
  })
  await prisma.sensor.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuC.id, name: "Sensor-C1-Moisture" } },
    update: {},
    create: {
      name: "Sensor-C1-Moisture", macAddress: "AA:BB:CC:DD:EE:14",
      latitude: 36.4720, longitude: 2.8310,
      minAnalogue: 0, maxAnalogue: 1023, minToConvertValue: 0, maxToConvertValue: 100, isActive: true,
      unit: "%", rowValueConversion: true,
      meshSensorId: 1, meshPin: 32,
      fk_mcu: mcuC.id, fk_sensorType: "soil_moisture",
    },
  })
  console.log("✅ Sensors seeded")

  // ─── Actuators ─────────────────────────────────────────────────
  const actuatorA1 = await prisma.actuator.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuA.id, name: "Valve-A1" } },
    update: {},
    create: {
      name: "Valve-A1", macAddress: "AA:BB:CC:DD:EE:21",
      latitude: 36.4703, longitude: 2.8277,
      targetState: false, isActive: true,
      meshActuatorId: 1, meshPin: 25,
      fk_mcu: mcuA.id, fk_actuatorType: "drip_valve",
    },
  })
  const actuatorB1 = await prisma.actuator.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuB.id, name: "Valve-B1" } },
    update: {},
    create: {
      name: "Valve-B1", macAddress: "AA:BB:CC:DD:EE:22",
      latitude: 36.4710, longitude: 2.8290,
      targetState: false, isActive: true,
      fk_mcu: mcuB.id, fk_actuatorType: "sprinkler",
    },
  })
  await prisma.actuator.upsert({
    where: { fk_mcu_name: { fk_mcu: mcuC.id, name: "Pump-C1" } },
    update: {},
    create: {
      name: "Pump-C1", macAddress: "AA:BB:CC:DD:EE:23",
      latitude: 36.4720, longitude: 2.8310,
      targetState: false, isActive: false,
      fk_mcu: mcuC.id, fk_actuatorType: "pump",
    },
  })
  console.log("✅ Actuators seeded")

  // ─── Actions ───────────────────────────────────────────────────
  const action1 = await prisma.actions.create({
    data: {
      actionVal: true,
      createdAt: new Date(Date.now() - 1000 * 60 * 30),
      sentAt:    new Date(Date.now() - 1000 * 60 * 29),
      ackedAt:   new Date(Date.now() - 1000 * 60 * 28),
      fk_actuator: actuatorA1.id,
    },
  })
  const action2 = await prisma.actions.create({
    data: {
      actionVal: false,
      createdAt: new Date(Date.now() - 1000 * 60 * 10),
      sentAt:    new Date(Date.now() - 1000 * 60 * 9),
      ackedAt:   new Date(Date.now() - 1000 * 60 * 8),
      fk_actuator: actuatorA1.id,
    },
  })
  console.log("✅ Actions seeded")

  // ─── EnvironmentData ───────────────────────────────────────────
  const now = Date.now()
  const readings = [
    { value: 45.2, rawValue: 463, minutesAgo: 60 },
    { value: 48.5, rawValue: 497, minutesAgo: 50 },
    { value: 52.1, rawValue: 534, minutesAgo: 40 },
    { value: 68.3, rawValue: 699, minutesAgo: 30 },
    { value: 71.5, rawValue: 733, minutesAgo: 20 },
    { value: 70.2, rawValue: 719, minutesAgo: 10 },
    { value: 69.8, rawValue: 715, minutesAgo:  0 },
  ]
  for (const r of readings) {
    await prisma.environmentData.create({
      data: {
        value:     r.value,
        rawValue:  r.rawValue,
        createdAt: new Date(now - r.minutesAgo * 60 * 1000),
        fk_sensor: sensorA1.id,
        fk_action: r.minutesAgo >= 30 ? action1.id : action2.id,
      },
    })
  }
  console.log("✅ EnvironmentData seeded")

  // ─── Schedules ─────────────────────────────────────────────────
  await prisma.schedule.upsert({
    where:  { id: "schedule-seed-1" },
    update: {},
    create: {
      id: "schedule-seed-1",
      name: "Arrosage matin — Parcelle A",
      repeatEveryDays: 1, duration: 1200, isActive: true,
      startAt:   new Date("2000-01-01T06:00:00"),
      startDate: new Date(),
      endDate:   new Date(Date.now() + 1000 * 60 * 60 * 24 * 90),
      weekDays:  ["MONDAY","TUESDAY","WEDNESDAY","THURSDAY","FRIDAY"],
      toggleAtThresholds: true,
      fk_actuator: actuatorA1.id,
    },
  })
  await prisma.schedule.upsert({
    where:  { id: "schedule-seed-2" },
    update: {},
    create: {
      id: "schedule-seed-2",
      name: "Arrosage soir — Parcelle B",
      repeatEveryDays: 2, duration: 2100, isActive: true,
      startAt:   new Date("2000-01-01T18:30:00"),
      startDate: new Date(),
      endDate:   new Date(Date.now() + 1000 * 60 * 60 * 24 * 90),
      weekDays:  ["MONDAY","WEDNESDAY","FRIDAY","SUNDAY"],
      toggleAtThresholds: false,
      fk_actuator: actuatorB1.id,
    },
  })
  console.log("✅ Schedules seeded")

  // ─── RoleMembers: farm-level admin + demo users ───────────────
  // Better-Auth super-admin: keep a farm-scoped ADMIN membership on the farm.
  const existingAdminMember = await prisma.roleMember.findFirst({
    where: {
      fk_user:            admin.id,
      fk_role:            "ADMIN",
      fk_irrigationField: null,
      fk_farmingUnit:     farm.id,
    },
    select: { id: true },
  })
  if (!existingAdminMember) {
    await prisma.roleMember.create({
      data: {
        fk_user:            admin.id,
        fk_role:            "ADMIN",
        fk_irrigationField: null,
        fk_farmingUnit:     farm.id,
      },
    })
  }

  // ─── Demo users (accounts only — fields assigned via the RBAC UI) ──────
  const demoAccounts: Array<{ email: string; password: string; name: string }> = [
    { email: "farmer@ioseeds.dz",  password: "ioseed2026", name: "Farmer Demo" },
    { email: "viewer@ioseeds.dz",  password: "ioseed2026", name: "Viewer Demo" },
  ]
  for (const acc of demoAccounts) {
    const existing = await prisma.user.findUnique({ where: { email: acc.email }, select: { id: true } })
    if (!existing) {
      await auth.api
        .signUpEmail({ body: { email: acc.email, password: acc.password, name: acc.name } })
        .catch((e) => console.log("**** signup error:", acc.email, e))
    }
    await prisma.user.updateMany({
      where: { email: acc.email },
      data:  { fk_farm: farm.id },
    })
  }
  console.log("✅ RoleMembers seeded (farm ADMIN for super-admin) + demo users created")
  console.log("🌱 Full seed complete!")
}

main()
  .catch(e => { console.error("❌ Seed error:", e); process.exit(1) })
  .finally(async () => { await prisma.$disconnect() })