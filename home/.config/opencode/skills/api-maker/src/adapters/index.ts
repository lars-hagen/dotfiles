import { censysAdapter } from "./censys.ts";
import { fofaWebAdapter } from "./fofa-web.ts";
import { leakixAdapter } from "./leakix.ts";
import { netlasAdapter } from "./netlas.ts";
import { replitAdapter } from "./replit.ts";
import { shodanAdapter } from "./shodan.ts";
import { get, register } from "./registry.ts";

export const adapters = [
  censysAdapter,
  fofaWebAdapter,
  leakixAdapter,
  netlasAdapter,
  replitAdapter,
  shodanAdapter,
].sort((left, right) => left.id.localeCompare(right.id));

for (const adapter of adapters) {
  if (!get(adapter.id)) register(adapter);
}

export {
  censysAdapter,
  fofaWebAdapter,
  leakixAdapter,
  netlasAdapter,
  replitAdapter,
  shodanAdapter,
};
