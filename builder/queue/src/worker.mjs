// The builder queue's Worker entry (golive-005). A Worker's main module may
// export only its handlers and Durable Object classes, so the routes live in
// src/routes.mjs.
import { BuilderQueue } from "./queue-do.mjs";
import { handleRequest } from "./routes.mjs";

export { BuilderQueue };

export default { fetch: handleRequest };
