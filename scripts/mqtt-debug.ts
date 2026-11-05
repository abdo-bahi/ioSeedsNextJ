/**
 * MQTT hardware-debug console for the ESP32 node.
 *
 * The firmware subscribes to  irrigation/<farm>/<field>/<mcu>/debug
 * and answers on             irrigation/<farm>/<field>/<mcu>/debug/report
 *
 * Usage:
 *   npm run debug:hw -- scan
 *   npm run debug:hw -- battery
 *   npm run debug:hw -- pin 34
 *   npm run debug:hw -- divider 26
 *   npm run debug:hw -- raw '{"cmd":"scan"}'
 */
import mqtt from "mqtt";
import * as dotenv from "dotenv";
dotenv.config({ quiet: true });

const FARM_ID = "cmuzxl6ym0012u8bi1wb492yk";
const FIELD_ID = "cmuzxl6yx0013u8bi9qfvg25u";
const MCU_ID = "cmuzxl6zi0016u8bixk8c69xi";

const BASE = `irrigation/${FARM_ID}/${FIELD_ID}/${MCU_ID}`;
const CMD_TOPIC = `${BASE}/debug`;
const REPORT_TOPIC = `${BASE}/debug/report`;

type Report = {
  requestId: string;
  fw: string;
  batteryPin: number;
  divider: number;
  adc: Record<string, { raw: number; v: number }>;
  batteryRaw: number;
  batteryMv: number;
  batteryMvSlow: number;
  batteryMv0db: number;
  batteryMv11db: number;
  batteryVoltage: number;
  batteryPercent: number;
  // battery probe
  mvOn?: number;
  mvOff?: number;
  mvOffSeries?: number[];
  voltageOn?: number;
  voltageOff?: number;
  percentOn?: number;
  percentOff?: number;
  sagPinMv?: number;
  sagCellV?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const client = mqtt.connect(process.env.MQTT_BROKER_URL!, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASSWORD,
  clientId: `debug-${Date.now()}`,
});

let waiter: ((r: Report) => void) | null = null;

client.on("message", (_topic, message) => {
  try {
    const report = JSON.parse(message.toString()) as Report;
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(report);
    } else {
      console.log("(unsolicited report)", JSON.stringify(report));
    }
  } catch {
    console.log("(non-JSON message)", message.toString());
  }
});

function send(payload: object, timeoutMs = 5000): Promise<Report | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: Report | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      waiter = null;
      resolve(r);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    waiter = finish;
    client.publish(CMD_TOPIC, JSON.stringify(payload), { qos: 1 });
  });
}

async function main() {
  await new Promise<void>((res, rej) => {
    client.once("connect", () => res());
    client.once("error", rej);
  });
  await new Promise<void>((res) => client.subscribe(REPORT_TOPIC, { qos: 1 }, () => res()));

  const [cmd, a] = process.argv.slice(2);

  let payload: object;
  switch (cmd) {
    case "pin":
      payload = { cmd: "batteryPin", pin: Number(a) };
      break;
    case "divider":
      // The firmware reads "divider"; "ratio" is accepted for old builds.
      payload = { cmd: "divider", divider: Number(a), ratio: Number(a) };
      break;
    case "battery":
      payload = { cmd: "battery" };
      break;
    case "raw":
      payload = JSON.parse(a);
      break;
    default:
      payload = { cmd: "scan" };
  }

  console.log("→", JSON.stringify(payload));
  // The battery probe drops WiFi, measures, reconnects: allow ~40 s.
  const report = await send(payload, cmd === "battery" ? 40000 : 5000);
  if (report) {
    console.log(JSON.stringify(report, null, 2));
    if (report.sagPinMv !== undefined) {
      console.log(
        `\nloaded ${report.mvOn?.toFixed(1)} mV → ${report.voltageOn?.toFixed(2)} V (${Math.round(
          report.percentOn ?? 0
        )}%)` +
          `\nquiet  ${report.mvOff?.toFixed(1)} mV → ${report.voltageOff?.toFixed(2)} V (${Math.round(
            report.percentOff ?? 0
          )}%)` +
          `\nsag    ${report.sagPinMv.toFixed(1)} mV at the pin = ${report.sagCellV?.toFixed(
            3
          )} V at the cell`
      );
    } else if (report.batteryMv0db !== undefined) {
      console.log(
        `\nbattery: ${report.batteryMv.toFixed(1)} mV at the pin × ${report.divider} = ` +
          `${report.batteryVoltage.toFixed(2)} V → ${report.batteryPercent.toFixed(0)}%` +
          `  (0 dB ${report.batteryMv0db.toFixed(1)} mV / 11 dB ${report.batteryMv11db.toFixed(1)} mV)`
      );
    }
  } else {
    console.log("no reply from the board within the timeout");
  }

  await sleep(100);
  client.end(true);
  process.exit(0);
}

main().catch((err) => {
  console.error("error:", err.message);
  client.end(true);
  process.exit(1);
});
