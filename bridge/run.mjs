#!/usr/bin/env node
import { loadConfig } from './config.mjs';
import { discoverOpenCodeServerUrl, OpenCodeClient } from './opencode.mjs';
import { BridgeWorkerClient } from './worker-client.mjs';
import { Bridge } from './bridge.mjs';

async function main() {
	const config = loadConfig(process.env);
	const opencodeBaseUrl = discoverOpenCodeServerUrl(process.env);
	const opencode = new OpenCodeClient({
		baseUrl: opencodeBaseUrl,
		serviceFile: config.opencodeServiceFile,
		requestTimeoutMs: config.requestTimeoutMs,
	});
	const worker = new BridgeWorkerClient({
		baseUrl: config.workerUrl,
		token: config.bridgeToken,
		workerId: config.workerId,
		requestTimeoutMs: config.requestTimeoutMs,
	});
	const bridge = new Bridge({ config, opencode, worker });
	const shutdown = (signal) => {
		console.log(`[assistant-bridge] received ${signal}; stopping without acknowledging in-flight work`);
		bridge.stop();
	};
	process.once('SIGINT', () => shutdown('SIGINT'));
	process.once('SIGTERM', () => shutdown('SIGTERM'));
	try {
		await bridge.run();
	} catch (error) {
		console.error(`[assistant-bridge] failed: ${String(error?.message ?? error).slice(0, 300)}`);
		process.exitCode = 1;
	}
}

await main();
