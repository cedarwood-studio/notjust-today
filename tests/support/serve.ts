// Serves a fetch-style handler (Request in, Response out) over plain HTTP on this machine.
import { createServer, type Server } from "node:http";

export function serve(handle: (req: Request) => Promise<Response>, port: number, host = "127.0.0.1"): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const request = new Request(`http://${host}:${port}${req.url}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body });
    try {
      const out = await handle(request);
      // No connection reuse: a pooled connection the server has just closed can stall the next request.
      res.writeHead(out.status, { ...Object.fromEntries(out.headers.entries()), connection: "close" });
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch (err) {
      res.writeHead(500);
      res.end(String(err));
    }
  });
  server.keepAliveTimeout = 0;
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}
