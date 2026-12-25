import type { Plugin } from "vite";
import { registerLanOpenRoutes } from "../lan/open-routes.mjs";
import { viteServerToRouteContext } from "./vite-context.ts";

export function lanOpenPlugin(): Plugin {
  return {
    name: "promptcut-lan-open",
    configureServer(server) {
      registerLanOpenRoutes(viteServerToRouteContext(server));
    },
  };
}
