import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("ohMyPi"),
  label: "Oh My Pi",
  featured: true,
  settingsSchema: OmpSettings,
  // Foreground from https://omp.sh/favicon.svg, cropped for inline use.
  icon: {
    viewBox: "8.5 11 48 48",
    fill: { light: "#7541cc", dark: "#b897ff" },
    paths: [
      {
        d: "M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z",
        gradient: {
          x1: 10,
          y1: 14,
          x2: 55,
          y2: 56,
          stops: [
            { offset: 0, color: "#f84fcc" },
            { offset: 0.5, color: "#9362f4" },
            { offset: 1, color: "#00dbe4" },
          ],
        },
      },
    ],
  },
});
