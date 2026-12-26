import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { defineProviderClient } from "@t3tools/provider-core/client";
import { OmpSettings } from "./settings.ts";

export const ompClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("ohMyPi"),
  label: "Oh My Pi",
  settingsSchema: OmpSettings,
  icon: {
    viewBox: "10 12 44 48",
    fill: { light: "#8039ce", dark: "#c58aff" },
    paths: [{ d: "M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z" }],
  },
});
