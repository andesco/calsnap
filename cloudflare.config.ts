import { bindings, defineConfig, exports } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .env.local. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

// Public template. The KV namespace has no ID, so Cloudflare can create it.
//
// To deploy with your own values, create a gitignored `cloudflare.local.config.ts`
// next to this file with the same default export. When it exists it replaces this
// config. Only a missing file is ignored; any error inside it stops the command
// instead of silently deploying this template.
const template = defineConfig({
	worker: {
		name: "calsnap",
		compatibilityDate: "2024-03-18",
		entrypoint: "index.js",
		workersDev: true,
		env: {
			ALLOWED_USER_EMAIL: bindings.text(""),
			TEAMSNAP_CLIENT_ID: bindings.text(""),
			TEAMSNAP_CLIENT_SECRET: bindings.secret(),
			CALSNAP_CALENDAR_STORE: bindings.kv(),
			ASSETS: bindings.assets(),
			TEAMSNAP_AUTH: bindings.durableObject({
				worker: "calsnap",
				exportName: "TeamSnapAuth",
			}),
		},
		exports: {
			TeamSnapAuth: exports.durableObject({ storage: "sqlite" }),
		},
	},
});

const local = await import("./cloudflare.local.config.ts")
	.then((module) => module.default)
	.catch((error) => {
		if (error?.code === "ERR_MODULE_NOT_FOUND" && String(error.message).includes("cloudflare.local.config")) return null;
		throw error;
	});

export default local ?? template;
