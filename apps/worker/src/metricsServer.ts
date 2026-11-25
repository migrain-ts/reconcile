import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Registry } from '@reconcile/core/observability';

export interface MetricsServer {
  /** Bound port (the ephemeral one when started with port 0). */
  port: number;
  close(): Promise<void>;
}

/** Tiny HTTP server: `GET /metrics` -> the registry's exposition, anything else 404. */
export async function startMetricsServer(registry: Registry, opts: { host: string; port: number }): Promise<MetricsServer> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) => res.writeHead(200, { 'content-type': registry.contentType }).end(body),
      () => res.writeHead(500).end(),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => resolve());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  };
}
