import { serve } from "@hono/node-server";
import { buildApp } from "./api.js";
import { API_PORT } from "./config.js";

const app = buildApp();
serve({ fetch: app.fetch, port: API_PORT }, () => {
  console.log(`API listening on port ${API_PORT}`);
});
