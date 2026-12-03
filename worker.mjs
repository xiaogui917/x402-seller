// Cloudflare Workers entry point.
import { handleRequest } from "./src/core.mjs";

export default {
  async fetch(request, env) {
    return handleRequest(request, env || {});
  },
};
