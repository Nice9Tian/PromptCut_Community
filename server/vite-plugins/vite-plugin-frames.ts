import type { Plugin } from "vite";
import { buildExtensions } from "./vite-plugin-hosted-gate.ts";
import { registerFramesRoutes } from "../routes/frames.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export * from "../routes/frames.ts";

export function framesPlugin(): Plugin {
  return {
    name: "promptcut-frames",
    configureServer(server) {
      registerFramesRoutes(viteServerToRouteContext(server, { buildExtensions }));
    },
  };
}
