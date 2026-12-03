// Deno Deploy entry point.
// core already derives the public origin from the incoming request
// (baseUrlFor falls back to new URL(request.url).origin when
// PUBLIC_BASE_URL is unset), so passing the raw environment through
// keeps 402 resource URLs and OpenAPI servers pointing at the
// deployed deno.net origin with zero required env vars.
import { handleRequest } from "./src/core.mjs";

Deno.serve((req) => handleRequest(req, Deno.env.toObject()));
