import type { QdrantClient } from "@qdrant/js-client-rest";
import { afterEach, expect, it, vi } from "vitest";
import { guardQdrantClient, isQdrantDryRun } from "../../core/qdrant/write-gate.js";

afterEach(() => vi.unstubAllEnvs());

it("admits reads and prevents every exposed write while dry-run is active", async () => {
  const raw = {
    getCollections: vi.fn(async () => ({ collections: [] })),
    createCollection: vi.fn(),
    createPayloadIndex: vi.fn(),
    delete: vi.fn(),
    deleteCollection: vi.fn(),
    upsert: vi.fn(),
    setPayload: vi.fn(),
  };
  const client = guardQdrantClient(raw as unknown as QdrantClient);

  vi.stubEnv("EMBED_DRY_RUN", "\\true");
  const options = { vectors: { size: 3, distance: "Cosine" as const } };
  await expect(client.createCollection("fixture", options)).rejects.toThrow("Qdrant write refused");
  await expect(client.createPayloadIndex("fixture", { field_name: "source", field_schema: "keyword" })).rejects.toThrow("Qdrant write refused");
  await expect(client.delete("fixture", { points: [1] })).rejects.toThrow("Qdrant write refused");
  await expect(client.deleteCollection("fixture")).rejects.toThrow("Qdrant write refused");
  await expect(client.upsert("fixture", { points: [] })).rejects.toThrow("Qdrant write refused");
  await expect(client.getCollections()).resolves.toEqual({ collections: [] });
  expect(client).not.toHaveProperty("setPayload");
  for (const operation of [raw.createCollection, raw.createPayloadIndex, raw.delete, raw.deleteCollection, raw.upsert])
    expect(operation).not.toHaveBeenCalled();

  vi.stubEnv("EMBED_DRY_RUN", "false");
  await client.createCollection("fixture", options);
  expect(raw.createCollection).toHaveBeenCalledExactlyOnceWith("fixture", options);
});

it("only disables dry-run for an empty or recognisably false setting", () => {
  for (const value of [undefined, "", "false", "'FALSE'", '"false"', " no ", "OFF", "0"]) {
    vi.stubEnv("EMBED_DRY_RUN", value);
    expect(isQdrantDryRun(), String(value)).toBe(false);
  }
  for (const value of ["\\true", "TRUE", "'true'", "true  ", "1", "yes", "on", "maybe", '"false', " "]) {
    vi.stubEnv("EMBED_DRY_RUN", value);
    expect(isQdrantDryRun(), value).toBe(true);
  }
});
