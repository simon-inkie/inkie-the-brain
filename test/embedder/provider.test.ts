import { describe, it, expect, afterEach, vi } from "vitest";
import { createProvider, providerName } from "../../core/embedder/provider.js";
import { config } from "../../core/config.js";
import { preflightTextEmbedding } from "../../core/embedder/provider-config.js";
import { workspaceProviderOptions } from "../../core/embedder/workspace-provider.js";

const dims = config.embeddingDimensions;

afterEach(() => vi.unstubAllGlobals());

function stubFetch(response: Partial<Response> & { json?: () => Promise<unknown> }) {
  const fn = vi.fn(async () => response as Response);
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("embedding provider selection", () => {
  it("defaults to gemini", () => {
    expect(providerName({})).toBe("gemini");
    expect(createProvider({}).name).toBe("gemini");
    expect(createProvider({}).metered).toBe(true);
  });

  it("selects the openai-compatible provider", () => {
    const p = createProvider({ EMBED_PROVIDER: "OpenAI" });
    expect(p.name).toBe("openai");
    expect(p.metered).toBe(false);
  });

  it("rejects an unknown provider", () => {
    expect(() => createProvider({ EMBED_PROVIDER: "nope" })).toThrow(/unknown EMBED_PROVIDER/i);
  });

  it("gemini without a key fails with the familiar message", async () => {
    await expect(createProvider({}).embed("x", "RETRIEVAL_QUERY")).rejects.toThrow(
      "GEMINI_API_KEY not set",
    );
  });

  it.each([undefined, '', ' \t'])("shares the Gemini model default with config (%j)", model => {
    const settings = preflightTextEmbedding({ EMBED_MODEL: model, GEMINI_API_KEY: "fixture-key" }, "RETRIEVAL_DOCUMENT");
    expect(settings.model).toBe(config.embeddingModel);
  });

  it.each(["fixture-key\n", "fixture\r\nkey", "fixture-key-☃"])("rejects malformed credentials before transport", async key => {
    const fetchFn = vi.fn();
    vi.stubGlobal("fetch", fetchFn);
    await expect(createProvider({ GEMINI_API_KEY: key }).embed("fixture", "RETRIEVAL_DOCUMENT")).rejects
      .toThrow(/^GEMINI_API_KEY is not a valid HTTP credential$/);
    await expect(createProvider({ EMBED_PROVIDER: "openai", EMBED_MODEL: "fixture", EMBED_API_KEY: key })
      .embed("fixture", "RETRIEVAL_DOCUMENT")).rejects.toThrow(/^EMBED_API_KEY is not a valid HTTP credential$/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("openai-compatible provider", () => {
  const vec = new Array(dims).fill(0.5);
  const ok = () => ({ ok: true, status: 200, json: async () => ({ data: [{ embedding: vec }] }) });

  it("posts to the base url with model, prefix and no key header for a local server", async () => {
    const fetchFn = stubFetch(ok());
    const p = createProvider({
      EMBED_PROVIDER: "openai",
      EMBED_MODEL: "nomic-embed-text",
      EMBED_BASE_URL: "http://localhost:9999/v1/",
      EMBED_QUERY_PREFIX: "search_query: ",
    });
    expect(await p.embed("hello", "RETRIEVAL_QUERY")).toEqual(vec);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:9999/v1/embeddings");
    expect(JSON.parse(init.body as string)).toEqual({
      model: "nomic-embed-text",
      input: "search_query: hello",
    });
    expect((init.headers as Record<string, string>).authorization).toBeUndefined();
  });

  it("sends a bearer key and dimensions when configured", async () => {
    const fetchFn = stubFetch(ok());
    const p = createProvider({
      EMBED_PROVIDER: "openai",
      EMBED_MODEL: "m",
      EMBED_API_KEY: "k",
      EMBED_SEND_DIMENSIONS: "true",
    });
    await p.embed("hello", "RETRIEVAL_DOCUMENT");
    const [, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer k");
    expect(JSON.parse(init.body as string).dimensions).toBe(dims);
  });

  it.each([undefined, '', ' \t'])("uses the keyless loopback default without following redirects (%j)", async endpoint => {
    const fetchFn = stubFetch(ok());
    const p = createProvider({ EMBED_PROVIDER: "openai", EMBED_MODEL: "fixture", EMBED_BASE_URL: endpoint });
    expect(p.metered).toBe(false);
    await p.embed("hello", "RETRIEVAL_DOCUMENT");
    expect(fetchFn).toHaveBeenCalledWith("http://localhost:11434/v1/embeddings", expect.objectContaining({ redirect: "error" }));
  });

  describe.each([
    ["standalone", (env: NodeJS.ProcessEnv) => createProvider(env).embed("hello", "RETRIEVAL_QUERY")],
    ["workspace", (env: NodeJS.ProcessEnv) => workspaceProviderOptions(env, dims).spend.createProvider().embedText("hello")],
  ] as const)("%s redirects", (_route, embed) => {
    it.each([
      { endpoint: "https://embeddings.example.test/v1", key: "fixture-key", redirect: "follow" },
      { endpoint: "https://embeddings.example.test/v1", key: undefined, redirect: "follow" },
      { endpoint: "http://127.0.0.1/v1", key: "fixture-key", redirect: "follow" },
      { endpoint: "http://127.0.0.1/v1", key: undefined, redirect: "error" },
    ])("uses redirect mode $redirect ($endpoint, key $key)", async ({ endpoint, key, redirect }) => {
      const fetchFn = vi.fn(async (url: string, init: RequestInit) => ok());
      vi.stubGlobal("fetch", fetchFn);

      await expect(embed({ EMBED_PROVIDER: "openai", EMBED_MODEL: "m", EMBED_BASE_URL: endpoint, EMBED_API_KEY: key }))
        .resolves.toEqual(vec);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      const [url, init] = fetchFn.mock.calls[0];
      expect(url).toBe(`${endpoint}/embeddings`);
      expect(new Request(url, init).redirect).toBe(redirect);
    });
  });

  it("requires EMBED_MODEL", async () => {
    stubFetch(ok());
    await expect(createProvider({ EMBED_PROVIDER: "openai" }).embed("x", "RETRIEVAL_QUERY")).rejects.toThrow(
      /EMBED_MODEL not set/,
    );
  });

  it("keeps the status code in the error so the retry classifier sees a 429", async () => {
    stubFetch({ ok: false, status: 429, text: async () => "fixture credential echoed by server" });
    await expect(
      createProvider({ EMBED_PROVIDER: "openai", EMBED_MODEL: "m" }).embed("x", "RETRIEVAL_QUERY"),
    ).rejects.toThrow(/^embedding request failed: HTTP 429$/);
  });

  it("fails loudly on a dimension mismatch", async () => {
    stubFetch({ ok: true, status: 200, json: async () => ({ data: [{ embedding: [1, 2, 3] }] }) });
    await expect(
      createProvider({ EMBED_PROVIDER: "openai", EMBED_MODEL: "m" }).embed("x", "RETRIEVAL_QUERY"),
    ).rejects.toThrow(/3 dimensions but EMBED_DIMENSIONS/);
  });
});

describe("keyless dry run", () => {
  it("embeds with no API key and never reaches a provider", async () => {
    vi.resetModules();
    vi.stubEnv("EMBED_DRY_RUN", "true");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("EMBED_PROVIDER", "openai"); // would throw (no EMBED_MODEL) if called
    vi.stubEnv("EMBED_MODEL", "");
    const fetchFn = vi.fn();
    vi.stubGlobal("fetch", fetchFn);
    const { embedTexts } = await import("../../core/embedder/text.js");
    const out = await embedTexts(["a", "b"], "RETRIEVAL_DOCUMENT");
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(config.embeddingDimensions);
    expect(out[0].every((v) => v === 0)).toBe(true);
    expect(fetchFn).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
