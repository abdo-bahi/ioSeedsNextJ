import { sseEvents } from "@/lib/sse"
import { timingSafeEqual } from "crypto"

// Constant-time check; an unset/short secret disables the endpoint (fail closed).
function workerSecretMatches(given: string | null): boolean {
  const expected = process.env.WORKER_SECRET
  if (!expected || expected.length < 16 || !given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function POST(req: Request) {
  const workerKey = req.headers.get("x-worker-key")
  if (!workerSecretMatches(workerKey)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }

  const { event, data } = await req.json()

  switch (event) {
    case "sensor_reading": sseEvents.sensorReading(data); break
    case "actuator_state": sseEvents.actuatorState(data); break
    case "device_status":  sseEvents.deviceStatus(data);  break
    case "command_ack":    sseEvents.commandAck(data);    break
    case "notification":   sseEvents.notification(data);  break
    default:
      return Response.json({ error: "Unknown event" }, { status: 400 })
  }

  return Response.json({ ok: true })
}