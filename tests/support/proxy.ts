// A pass-through to the test Worker that can lose its connection: down, every open connection is cut and new ones are
// refused, so the browser's requests fail the way they do with no signal, the service worker's own included. (Playwright's
// offline switch doesn't reach a service worker in every engine: in Firefox the worker's requests still go out.)
import { createServer, request } from "node:http";
import type { Socket } from "node:net";

export function switchableProxy(port: number, target: number) {
  const sockets = new Set<Socket>();
  let up = true;
  const server = createServer((req, res) => {
    // The Host header goes through unchanged, so the Worker builds its addresses (the sign-in's return address) on this port.
    const out = request({ host: "localhost", port: target, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.rawHeaders);
      r.pipe(res);
    });
    out.on("error", () => res.destroy());
    req.pipe(out);
  });
  server.on("connection", (s: Socket) => {
    if (!up) return s.destroy();
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return {
    listen: () => new Promise<void>((ok) => server.listen(port, "localhost", () => ok())),
    close: () => new Promise<void>((ok) => (server.closeAllConnections(), server.close(() => ok()))),
    setUp(on: boolean) {
      up = on;
      if (!on) for (const s of sockets) s.destroy();
    },
  };
}
