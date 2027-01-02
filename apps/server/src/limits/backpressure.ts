/** Stops a reader that cannot keep up from filling the server's memory. */
import { WebSocket } from "ws";
import type { Limits } from "./defaults.js";

export interface Receiver {
  readonly socket: Pick<WebSocket, "readyState" | "bufferedAmount" | "send" | "terminate">;
  allowance: number;
}

export type Delivery = "sent" | "dropped" | "terminated";

export function deliver(
  receiver: Receiver,
  bytes: Uint8Array,
  limits: Pick<Limits, "softBuffer" | "hardBuffer">,
  droppable: boolean,
): Delivery {
  const { socket } = receiver;
  if (socket.readyState !== WebSocket.OPEN) return "dropped";
  const waiting = socket.bufferedAmount;
  if (waiting <= limits.softBuffer) receiver.allowance = 0;
  if (waiting > limits.hardBuffer + receiver.allowance) {
    // A close frame would only queue behind everything it has not read.
    socket.terminate();
    return "terminated";
  }
  if (droppable && waiting > limits.softBuffer) return "dropped";
  socket.send(bytes);
  return "sent";
}
