import assert from "node:assert/strict";
import test from "node:test";

test("web client bridge sends all compat account operations through the RPC endpoint", async () => {
  const originalFetch = globalThis.fetch;
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const requests: Array<{
    args: unknown[];
    headers: Record<string, string>;
    httpMethod: string | undefined;
    method: string;
    url: string;
  }> = [];
  const stored: Record<string, string> = {};
  const windowMock = {
    history: {
      replaceState: () => undefined,
      state: null
    },
    location: { href: "http://localhost/?ccr_web_token=test-token" },
    sessionStorage: {
      getItem: (key: string) => stored[key] ?? null,
      setItem: (key: string, value: string) => { stored[key] = value; }
    }
  };
  Object.defineProperty(globalThis, "window", { configurable: true, value: windowMock });
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body)) as { args: unknown[]; method: string };
    requests.push({
      args: body.args,
      headers: init?.headers as Record<string, string>,
      httpMethod: init?.method,
      method: body.method,
      url: String(input)
    });
    return new Response(JSON.stringify({ ok: true, value: { method: body.method } }), {
      headers: { "content-type": "application/json" },
      status: 200
    });
  };

  try {
    await import("@ccr/ui/web-client-bridge.ts");
    type CompatAccountsBridge = {
      getCompatAccounts: () => Promise<unknown>;
      upsertCompatAccount: (request: { home: string; name: string; provider: "agy" | "codex" }) => Promise<unknown>;
      setCompatAccountEnabled: (request: { enabled: boolean; name: string; provider: "agy" | "codex" }) => Promise<unknown>;
      probeCompatAccountQuota: (request: { name: string; provider: "agy" | "codex" }) => Promise<unknown>;
    };
    const bridge = (globalThis.window as unknown as { ccr?: CompatAccountsBridge }).ccr;
    assert.ok(bridge);
    const upsert = { home: "C:/Users/test/.antigravity", name: "work", provider: "agy" } as const;
    const toggle = { enabled: false, name: "default", provider: "codex" } as const;
    const probe = { name: "work", provider: "agy" } as const;

    assert.deepEqual(await bridge.getCompatAccounts(), { method: "getCompatAccounts" });
    assert.deepEqual(await bridge.upsertCompatAccount(upsert), { method: "upsertCompatAccount" });
    assert.deepEqual(await bridge.setCompatAccountEnabled(toggle), { method: "setCompatAccountEnabled" });
    assert.deepEqual(await bridge.probeCompatAccountQuota(probe), { method: "probeCompatAccountQuota" });

    assert.deepEqual(requests.map(({ method, args }) => ({ method, args })), [
      { args: [], method: "getCompatAccounts" },
      { args: [upsert], method: "upsertCompatAccount" },
      { args: [toggle], method: "setCompatAccountEnabled" },
      { args: [probe], method: "probeCompatAccountQuota" }
    ]);
    assert.ok(requests.every(({ url }) => url === "/api/ccr/rpc"));
    assert.ok(requests.every(({ httpMethod }) => httpMethod === "POST"));
    assert.ok(requests.every(({ headers }) => headers["content-type"] === "application/json"));
    assert.ok(requests.every(({ headers }) => headers["x-ccr-web-auth"] === "test-token"));
    assert.equal(stored["ccr.webAuthToken"], "test-token");
  } finally {
    globalThis.fetch = originalFetch;
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
});
