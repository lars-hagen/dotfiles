import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// models.json lists "<id>:flex" variants under openrouter; OpenRouter has no such slug,
// so send the base model ID and request the flex tier via service_tier instead.
const FLEX_SUFFIX = ":flex";

export default function (pi: ExtensionAPI) {
	pi.on("before_provider_request", (event, ctx) => {
		if (ctx.model?.provider !== "openrouter" || !ctx.model.id.endsWith(FLEX_SUFFIX)) return;
		const model = ctx.model.id.slice(0, -FLEX_SUFFIX.length);
		return { ...(event.payload as Record<string, unknown>), model, service_tier: "flex" };
	});
}
