import { startRulesService } from "./service.mjs";

let running = null;

export default {
	id: "agent-purge",
	async server(input, options = {}) {
		if (running) {
			await running.close();
			running = null;
		}
		running = await startRulesService({ port: Number(options.port ?? 7791), cwd: input.directory || process.cwd(), getOptions: () => options });
		return {};
	},
};
