// Shared helpers for the ESP-NOW mesh CONFIG payload.
// Kept dependency-free so both the worker (tsx, relative import) and the tRPC
// routers can use exactly the same shape.

export const MESH_MAX_HOPS_CAP = 8;
export const PAIRING_SECONDS_CAP = 1800;

// ACK names on the wire (MQTT JSON). The firmware still uses compact numeric
// message types inside the ESP-NOW frame; the gateway translates them to these
// explicit strings so server code never compares to 6/7/8.
export const MESH_ACK = {
  PAIR_OK: "pair_ok",
  CONFIG: "config",
  COMMAND: "command",
  SCHEDULES: "schedules",
} as const;

export type MeshAckName = (typeof MESH_ACK)[keyof typeof MESH_ACK];

// Numeric driver codes understood by the firmware.
export const MESH_DRIVER_CODE: Record<string, number> = {
  ANALOG: 1,
  DHT_TEMP: 2,
  DHT_HUMIDITY: 3,
};

export type MeshSensorForConfig = {
  id: string;
  meshSensorId: number | null;
  meshPin: number | null;
  sensorType: { meshDriver: string } | null;
};

export type MeshActuatorForConfig = {
  id: string;
  meshActuatorId: number | null;
  meshPin: number | null;
};

export type MeshCfgSource = {
  configVersion: number;
  reportIntervalSec: number;
};

export function meshTopic(farmId: string, fieldId: string) {
  return `irrigation/${farmId}/${fieldId}/mesh/down`;
}

// CONFIG sent to a node. A node may host several sensors; each entry tells the
// firmware how to read its hardware and which short ID to put in the report.
// A sensor without a wire ID or a pin cannot be read, so it is left out.
export function meshCfg(
  mcu: MeshCfgSource,
  sensors: MeshSensorForConfig[],
  actuators: MeshActuatorForConfig[] = []
) {
  return {
    version: mcu.configVersion,
    intervalSec: mcu.reportIntervalSec,
    sensors: sensors
      .filter(
        (s): s is MeshSensorForConfig & { meshSensorId: number; meshPin: number } =>
          s.meshSensorId !== null && s.meshPin !== null
      )
      .map((s) => ({
        id: s.meshSensorId,
        driver:
          MESH_DRIVER_CODE[s.sensorType?.meshDriver ?? "ANALOG"] ??
          MESH_DRIVER_CODE.ANALOG,
        pin: s.meshPin,
      })),
    actuators: actuators
      .filter(
        (a): a is MeshActuatorForConfig & { meshActuatorId: number; meshPin: number } =>
          a.meshActuatorId !== null && a.meshPin !== null
      )
      .map((a) => ({ id: a.meshActuatorId, pin: a.meshPin })),
  };
}
