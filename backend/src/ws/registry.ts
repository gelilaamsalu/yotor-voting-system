import { WebSocketServer } from 'ws';

// Holds the WebSocket server so modules can broadcast without importing server.ts (circular import).
let instance: WebSocketServer | null = null;

export function setWss(wss: WebSocketServer) {
  instance = wss;
}

export function getWss(): WebSocketServer | null {
  return instance;
}
