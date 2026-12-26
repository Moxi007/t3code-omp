import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("ohMyPi"),
  label: "Oh My Pi",
  featured: true,
  settingsSchema: OmpSettings,
  icon: {
    viewBox: "0 0 64 64",
    fill: { light: "#0f0a14", dark: "#0f0a14" },
    paths: [
      {
        d: "M0 0h64v64H0z",
        fill: { light: "#0f0a14", dark: "#0f0a14" },
      },
      {
        d: "M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z",
        gradient: {
          x1: 14,
          y1: 16,
          x2: 50,
          y2: 56,
          stops: [
            { offset: 0, color: "#ed4abf" },
            { offset: 0.5, color: "#9b4dff" },
            { offset: 1, color: "#5ad8e6" },
          ],
        },
      },
    ],
  },
});
