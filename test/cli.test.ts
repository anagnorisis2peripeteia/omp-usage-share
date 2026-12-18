import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Stock omp, isolated configuration and a real OpenAI-compatible loopback transport.
const cli = resolve(import.meta.dir, "../node_modules/@oh-my-pi/pi-coding-agent/src/cli.ts");
const command = process.env.OMP_TEST_BIN ? [process.env.OMP_TEST_BIN] : [process.execPath, cli];
const extension = resolve(import.meta.dir, "../index.ts");
const primary = "deepseek-v4-pro",
  fallback = "gpt-6-luna";
const providers = ["share-a", "share-b"];

const group = "usage-share/deepseek";
const luna = `share-a/${fallback}`;
for (const [scenario, usage, expected, reject] of [
  ["balances normalized plan shares", [35, 10], [`share-b/${primary}`], undefined],
  ["skips a capped plan", [10, 40], [`share-a/${primary}`], undefined],
  ["walks normal fallback without calling a capped plan", [70, 40], [luna], undefined],
  [
    "rotates on a pre-output quota refusal",
    [7, 20],
    [`share-a/${primary}`, `share-b/${primary}`],
    `share-a/${primary}`,
  ],
  ["accepts a pool as the next ordinary fallback", [45, 10], [luna, `share-b/${primary}`], luna],
] as const)
  test(
    scenario,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "omp-share-cli-"));
      const seen: string[] = [];
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
          if (req.method !== "POST") return new Response(null, { status: 404 });
          const provider = new URL(req.url).pathname.split("/")[1];
          if (req.headers.get("authorization") !== `Bearer local-${provider}`)
            return new Response("Wrong provider key", { status: 403 });
          const { model } = (await req.json()) as { model: string };
          const route = `${provider}/${model}`;
          if (seen.at(-1) !== route) seen.push(route);
          if (route === reject)
            return Response.json(
              {
                error: {
                  code: "usage_limit_reached",
                  message: "You have reached your usage limit.",
                },
              },
              { status: 429, headers: { "Retry-After": "0.001" } },
            );
          const body = [
            { delta: { role: "assistant", content: "LOCAL_REPLY" }, finish_reason: null },
            { delta: {}, finish_reason: "stop" },
          ]
            .map(
              (choice) =>
                `data: ${JSON.stringify({ id: "chatcmpl-test", object: "chat.completion.chunk", created: 1234567890, model, choices: [{ index: 0, ...choice }] })}\n\n`,
            )
            .join("");
          return new Response(body + "data: [DONE]\n\n", {
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      try {
        await Bun.write(
          join(root, "models.yml"),
          JSON.stringify({
            providers: Object.fromEntries(
              providers.map((p) => [
                p,
                {
                  api: "openai-completions",
                  apiKey: `local-${p}`,
                  baseUrl: `http://127.0.0.1:${server.port}/${p}/v1`,
                  models: [primary, fallback].map((id) => ({
                    id,
                    name: id,
                    reasoning: false,
                    input: ["text"],
                    contextWindow: 128000,
                    maxTokens: 16000,
                  })),
                },
              ]),
            ),
          }),
        );
        await Bun.write(
          join(root, "config.yml"),
          JSON.stringify({
            modelRoles: {
              default: reject === luna ? luna : group,
              "ds-a": `share-a/${primary}`,
              "ds-b": `share-b/${primary}`,
            },
            retry: {
              enabled: true,
              modelFallback: true,
              rateLimitWalksChain: true,
              maxRetries: 1,
              baseDelayMs: 5,
              fallbackChains: { default: [reject === luna ? group : luna] },
            },
          }),
        );
        await Bun.write(
          join(root, "usage-share.json"),
          JSON.stringify({ deepseek: { "@ds-a": 70, "@ds-b": 40 } }),
        );
        const meters = join(root, "meters.ts");
        await Bun.write(
          meters,
          `export default function(pi) {
			for (const [id, used] of Object.entries(${JSON.stringify(Object.fromEntries(providers.map((p, i) => [p, usage[i]])))})) {
				pi.registerProvider(id, { usage: { id, async fetchUsage() {
					return { provider:id, fetchedAt:Date.now(), limits:[{ id:'day', label:'day', scope:{provider:id}, amount:{unit:'percent',used}, window:{id:'day',label:'day',durationMs:86400000,resetsAt:Date.now()+43200000} }] };
				} } });
			}
		}`,
        );
        const proc = Bun.spawn(
          [...command, "--no-session", "-e", meters, "-e", extension, "-p", "reply OK"],
          {
            cwd: root,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            timeout: 15000,
            env: {
              HOME: root,
              PATH: process.env.PATH,
              PI_CODING_AGENT_DIR: root,
              OMP_NO_UPDATE_CHECK: "1",
              PI_SKIP_VERSION_CHECK: "1",
              NO_COLOR: "1",
            },
          },
        );
        const [out, err, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect(code, `${err}\n${out}`).toBe(0);
        expect(out, err).toContain("LOCAL_REPLY");
        expect(seen, err).toEqual([...expected]);
      } finally {
        server.stop(true);
        await rm(root, { recursive: true, force: true });
      }
    },
    20000,
  );
