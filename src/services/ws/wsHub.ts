import type { Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { ZeroHeroWsEnvelope } from '../strategies/zeroHero/zeroHeroTypes.js';

export class WsHub {
  private wss: WebSocketServer | null = null;

  attach(server: Server): void {
    this.wss = new WebSocketServer({ server, path: '/ws' });
    this.wss.on('connection', (socket) => {
      socket.send(
        JSON.stringify({
          type: 'WS_CONNECTED',
          timestamp: new Date().toISOString(),
        })
      );
    });
  }

  broadcast(message: ZeroHeroWsEnvelope | { type: string; payload: unknown }): void {
    if (!this.wss) return;
    const raw = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }
}
