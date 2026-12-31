import assert from "node:assert/strict";
import { it } from "node:test";
import {
	redactArgv,
	redactArgvItems,
	redactChunks,
	redactText,
	redactUrl,
	redactValue,
} from "../../src/portable/redact.js";

await it("redacts credential queries and OAuth fragments, including on malformed URLs", () => {
	const oauth = redactUrl(
		"https://app.example.com/cb#access_token=tok123&state=keep&id-token=jwt999",
	);
	assert.doesNotMatch(oauth, /tok123|jwt999/u);
	assert.match(oauth, /state=keep/u);
	const anchor = "https://docs.example.com/guide#getting-started";
	assert.equal(redactUrl(anchor), anchor);

	const normalized = redactUrl(
		"https://api.example.com/v1?X-Api-Key=k1&x-auth-token=k2&session-key=k3&csrf-token=k4&xsrf-token=k5&private-key=k6&page=2",
	);
	assert.doesNotMatch(normalized, /k[1-6]/u);
	assert.match(normalized, /page=2/u);

	const malformed = redactUrl(
		"https://alice:hunter2@[::1::bad]:99999/cb?access_token=secretval99&page=1#csrf-token=cs1",
	);
	assert.doesNotMatch(malformed, /hunter2|secretval99|cs1/u);
	assert.match(malformed, /page=1/u);
});

await it("redacts authentication text and proxy URLs without swallowing lines after empty headers", () => {
	const sample = [
		"bearer abcdefgh12345678 and BEARER zzzzzzzz99999999",
		"basic settings stay visible while Basic dXNlcjpwYXNz is hidden",
		"WS://u:p@socket.test/feed?token=t1",
		"wss://socket.test/feed#access_token=t2",
		"SOCKS5://proxyuser:proxypass@127.0.0.1:1080",
		"socks5h://proxyuser:proxypass@127.0.0.1:1080",
		"X-Subscription-Token: sub-secret-99",
		"Api-Key: api-secret-88",
		"Proxy-Authorization: proxy-secret-77",
		"Cookie:   \nTitle: Public page",
	].join("\n");
	const output = redactText(sample);
	assert.doesNotMatch(
		output,
		/abcdefgh12345678|zzzzzzzz99999999|dXNlcjpwYXNz|:p@|t[12]|proxypass|sub-secret-99|api-secret-88|proxy-secret-77/u,
	);
	assert.match(output, /basic settings stay visible/u);
	assert.match(output, /Cookie: {3}\nTitle: Public page/u);
});

await it("redacts a sensitive header split between output chunks", () => {
	const output = [
		...redactChunks(["X-Subscription-To", "ken: sub-", "secret-99\nCookie:\nTitle: Public"]),
	].join("");
	assert.doesNotMatch(output, /sub-secret-99/u);
	assert.match(output, /Cookie:\nTitle: Public/u);
});

await it("redacts values under normalized sensitive keys while retaining public data", () => {
	assert.deepEqual(
		redactValue({
			auth_token: "s1",
			"auth-token": "s2",
			session_token: "s3",
			secret_key: "s4",
			"x-subscription-token": "s5",
			publicField: "visible",
		}),
		{
			auth_token: "[REDACTED]",
			"auth-token": "[REDACTED]",
			session_token: "[REDACTED]",
			secret_key: "[REDACTED]",
			"x-subscription-token": "[REDACTED]",
			publicField: "visible",
		},
	);
});

await it("redacts positional CLI secrets after value flags, switches, and optional arguments", () => {
	for (const prefix of [
		[
			"--session",
			"my-sess",
			"cookies",
			"set",
			"--url",
			"https://example.com",
			"--expires",
			"1700000000",
			"--same-site",
			"Strict",
			"--secure",
			"sid",
		],
		["cookies", "set", "--json", "true", "sid"],
		["--restore", "my-profile", "cookies", "set", "sid"],
		["--restore", "cookies", "set", "sid"],
		["storage", "session", "set", "--json", "k"],
		["set", "credentials", "alice"],
		["set", "headers"],
	]) {
		assert.deepEqual(redactArgv([...prefix, "-secret"]), [...prefix, "[REDACTED]"]);
	}
	const curl = ["cookies", "set", "--curl", "/tmp/request.curl"];
	assert.deepEqual(redactArgv(curl), curl);
	assert.deepEqual(redactArgvItems(["cookies", "set", "--json", "true", 123, "-secret"]), [
		"cookies",
		"set",
		"--json",
		"true",
		123,
		"[REDACTED]",
	]);
});
