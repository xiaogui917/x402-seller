// Node 22 entry point: adapts node:http to the Web-standard core handler.
import http from "node:http";
import { handleRequest } from "./src/core.mjs";

const port = Number(process.env.PORT || 4021);

const server = http.createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || "localhost"}${req.url}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(",") : v);
    }
    if (!headers.has("x-forwarded-for") && req.socket.remoteAddress) {
      headers.set("x-forwarded-for", req.socket.remoteAddress);
    }
    const request = new Request(url, { method: req.method, headers });
    const response = await handleRequest(request, process.env);
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "internal_error", charged: false }));
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`x402-seller listening on http://0.0.0.0:${port}`);
  console.log("paid routes: GET /v1/usdc-receipt ($0.002)  GET /v1/summarize ($0.003)  GET /v1/usdc-flow ($0.003)");
  console.log("free routes: GET /  GET /health  GET /openapi.json  GET /.well-known/x402  GET /llms.txt");
});
