import { isEmbedDryRun } from "../dry-run.mjs";
import type { QdrantClient } from "@qdrant/js-client-rest";

const reads = ["count", "getAliases", "getCollection", "getCollections", "retrieve", "scroll", "search"] as const;
const writes = ["createCollection", "createPayloadIndex", "delete", "deleteCollection", "upsert"] as const;
type Operation = typeof reads[number] | typeof writes[number];

export function isQdrantDryRun(): boolean {
  return isEmbedDryRun(process.env.EMBED_DRY_RUN);
}

/** Expose only audited operations. Never pass the raw SDK client to callers. */
export function guardQdrantClient(raw: QdrantClient): Pick<QdrantClient, Operation> {
  const client = Object.create(null);
  for (const method of reads) {
    client[method] = (...args: unknown[]) => Reflect.apply(raw[method], raw, args);
  }
  for (const method of writes) {
    client[method] = async (...args: unknown[]) => {
      if (isQdrantDryRun()) throw new Error(`EMBED_DRY_RUN: Qdrant write refused (${method})`);
      return Reflect.apply(raw[method], raw, args);
    };
  }
  return Object.freeze(client);
}
