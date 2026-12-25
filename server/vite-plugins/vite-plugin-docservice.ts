import type { Plugin } from "vite";
import { buildExtensions } from "./vite-plugin-hosted-gate.ts";
import { registerDocserviceRoutes } from "../routes/docservice.ts";
import { viteServerToRouteContext } from "./vite-context.ts";

export { lanHostRequested, isLoopbackListen, createLanHosting } from "../routes/docservice.ts";

export function docservicePlugin(): Plugin {
  return {
    name: "promptcut-docservice",
    apply: "serve",
    async configureServer(server) {
      await registerDocserviceRoutes(viteServerToRouteContext(server, { buildExtensions }));
    },
  };
}

export default docservicePlugin;
