import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
type Outcome = "ready" | "changed" | "quit";
const connection = require("../electron/server-connection.cjs") as {
	serverOrigin(input: unknown): string;
	readServer(profile: string): string | null;
	saveServer(profile: string, origin: string | null): void;
	reachServer(url: string, options: object): Promise<Outcome>;
};

describe("shared server address", () => {
	it("keeps one bare origin, adding http:// to host:port", () => {
		assert.equal(connection.serverOrigin(" 100.64.0.10:3781 "), "http://100.64.0.10:3781");
		assert.equal(connection.serverOrigin("https://learn.example.com/"), "https://learn.example.com");
		for (const bad of ["", "  ", null, 3, "ftp://host", "file:///etc/passwd", "javascript:alert(1)", "http://user:pw@host", "http://host/path", "http://host/?a=1", "http://"]) {
			assert.throws(() => connection.serverOrigin(bad), String(bad));
		}
	});

	it("round-trips through the profile; missing or damaged records mean the local server", () => {
		const profile = mkdtempSync(join(tmpdir(), "lh-connection-"));
		try {
			assert.equal(connection.readServer(profile), null);
			connection.saveServer(profile, "http://10.0.0.2:3781");
			assert.equal(connection.readServer(profile), "http://10.0.0.2:3781");
			assert.deepEqual(readdirSync(profile), ["connection.json"], "no temporary file remains");
			assert.throws(() => connection.saveServer(profile, "http://host/path"));
			assert.equal(connection.readServer(profile), "http://10.0.0.2:3781", "a refused address keeps the old one");
			writeFileSync(join(profile, "connection.json"), "{");
			assert.equal(connection.readServer(profile), null);
			connection.saveServer(profile, null);
			assert.deepEqual(readdirSync(profile), []);
		} finally { rmSync(profile, { recursive: true, force: true }); }
	});
});

describe("reaching the shared server", () => {
	function attempt(waits: boolean[], answers: number[], extra: object = {}) {
		const shown: { buttons: string[] }[] = [];
		const result = connection.reachServer("http://10.0.0.2:3781", {
			wait: async () => { if (!waits.shift()) throw new Error("refused"); },
			dialog: { showMessageBox: async (options: { buttons: string[] }) => { shown.push(options); return { response: answers.shift() }; } },
			askServer: async () => true, ...extra,
		});
		return { result, shown };
	}
	it("retries on request and never offers local data as a fallback", async () => {
		const { result, shown } = attempt([false, false, true], [0, 0]);
		assert.equal(await result, "ready");
		assert.equal(shown.length, 2);
		assert.deepEqual(shown[0]!.buttons, ["Retry", "Change Server…", "Quit"]);
	});
	it("quit and a saved new address end the wait; a cancelled address form asks again", async () => {
		assert.equal(await attempt([false], [2]).result, "quit");
		assert.equal(await attempt([false], [1]).result, "changed");
		const cancelled = attempt([false, true], [1], { askServer: async () => false });
		assert.equal(await cancelled.result, "ready");
	});
	it("asks before probing again after a failed page load, so a server that answers cannot cause a reload loop", async () => {
		const { result, shown } = attempt([true], [0], { loadFailed: true });
		assert.equal(await result, "ready");
		assert.equal(shown.length, 1);
	});
	it("names the address a server redirects to instead of loading it", async () => {
		const server = createServer((request, response) => {
			response.writeHead(302, { location: request.url === "/" ? "https://login.example.com/start" : "/" }).end();
		}).listen(0, "127.0.0.1");
		await once(server, "listening");
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		try {
			const details: string[] = [];
			const dialog = { showMessageBox: async ({ detail }: { detail: string }) => { details.push(detail); return { response: 2 }; } };
			assert.equal(await connection.reachServer(url, { dialog, askServer: async () => true }), "quit");
			assert.match(details[0]!, /redirects to https:\/\/login\.example\.com\./);
			assert.equal(await connection.reachServer(`${url}/same-origin`, { dialog, askServer: async () => true }), "ready");
		} finally { server.close(); }
	});
	it("an application quit wins over a late success", async () => {
		const controller = new AbortController();
		const { result } = attempt([], [], { signal: controller.signal, wait: async () => { controller.abort(); } });
		assert.equal(await result, "quit");
	});
});

describe("preload on a shared server", () => {
	it("drops every entry that hands out this computer's paths and uses the server's subscriptions", () => {
		let bridge: Record<string, unknown> = {};
		runInNewContext(readFileSync(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
			process: { platform: "darwin", argv: ["--lh-web-subscriptions", "--lh-remote-server"] },
			require: () => ({
				contextBridge: { exposeInMainWorld: (_name: string, api: Record<string, unknown>) => { bridge = api; } },
				ipcRenderer: { on() {}, send() {}, invoke() {}, sendSync() {} }, webUtils: {},
			}),
		});
		for (const name of ["getPathForFile", "chooseAttachmentFolder", "openPluginsFolder"]) assert.equal(name in bridge, false, name);
		assert.equal(bridge.subscriptionTransport, "web");
		assert.equal(bridge.platform, "darwin");
	});
});
