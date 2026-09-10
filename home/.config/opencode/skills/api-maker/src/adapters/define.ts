import type {
  AdapterAction,
  AdapterAuth,
  AdapterContext,
  AdapterDefinition,
  BrowserMode,
  CliArg,
  Json,
  Risk,
} from "../types.ts";
import { validateAdapter } from "./registry.ts";

export function defineAdapter<const T extends AdapterDefinition>(definition: T): T {
  const errors = validateAdapter(definition);
  if (errors.length > 0) {
    throw new TypeError(`invalid adapter ${JSON.stringify(definition.id)}: ${errors.join("; ")}`);
  }
  return definition;
}

export type {
  AdapterAction,
  AdapterAuth,
  AdapterContext,
  AdapterDefinition,
  BrowserMode,
  CliArg,
  Json,
  Risk,
};
