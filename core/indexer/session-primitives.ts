import { createHash } from "node:crypto";

export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  [key: string]: unknown;
}

export function extractTextContent(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  const texts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text) {
      texts.push(block.text);
    }
    // Skip thinking, toolCall, toolResult, image blocks
  }
  return texts.join("\n");
}

function sessionPointId(identity: string): string {
  const hash = createHash("sha256").update(identity).digest("hex");
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    hash.slice(12, 16),
    hash.slice(16, 20),
    hash.slice(20, 32),
  ].join("-");
}

export function messagePointId(sessionId: string, messageId: string): string {
  return sessionPointId(`io-messages:${sessionId}:${messageId}`);
}

export interface CCPair {
  pairIndex: number;
  userContent: string | null;
  userMessageId: string | null;
  assistantContent: string | null;
  assistantMessageId: string | null;
  timestamp: string;
  timestampMs: number;
  /**
   * Index (into the `lines` array this pair was parsed from) of the LAST line
   * that contributes to this pair, or null when this pair is not a safe place
   * to resume from.
   *
   * Only null for the trailing user-with-no-response pair: an assistant line
   * appended later ABSORBS that user into a complete pair, so a resume point
   * after it would mis-parse the assistant as an orphan and permanently lose
   * the user half of the pair. Every other pair is final the moment it is
   * emitted and can never be changed by a later append.
   */
  endLineIndex: number | null;
}

export interface ClaudeMessage {
  type: 'user' | 'assistant';
  content: string;
  id: string;
  timestampStr: string;
  timestampMs: number;
  lineIndex: number;
}

export function pairClaudeMessages(
  messages: Iterable<ClaudeMessage>, startPairIndex: number, closeUserAtNextLine = false,
): CCPair[] {
  const pairs: CCPair[] = [];
  let currentUser: { content: string; id: string; timestamp: string; timestampMs: number; lineIndex: number } | null = null;
  let pairIndex = startPairIndex;

  for (const { type, content, id, timestampStr, timestampMs, lineIndex } of messages) {
    if (type === "user") {
      // The next user closes the previous turn. Workspace checkpoints cover
      // both lines so they can verify the evidence that closed the turn.
      if (currentUser) {
        pairs.push({
          pairIndex: pairIndex++,
          userContent: currentUser.content,
          userMessageId: currentUser.id,
          assistantContent: null,
          assistantMessageId: null,
          timestamp: currentUser.timestamp,
          timestampMs: currentUser.timestampMs,
          endLineIndex: closeUserAtNextLine ? lineIndex : currentUser.lineIndex,
        });
      }
      currentUser = {
        content,
        id,
        timestamp: timestampStr,
        timestampMs,
        lineIndex,
      };
    } else if (type === "assistant") {
      if (currentUser) {
        pairs.push({
          pairIndex: pairIndex++,
          userContent: currentUser.content,
          userMessageId: currentUser.id,
          assistantContent: content,
          assistantMessageId: id,
          timestamp: currentUser.timestamp,
          timestampMs: currentUser.timestampMs,
          endLineIndex: lineIndex,
        });
        currentUser = null;
      } else {
        // Orphan assistant (e.g. after /compact)
        pairs.push({
          pairIndex: pairIndex++,
          userContent: null,
          userMessageId: null,
          assistantContent: content,
          assistantMessageId: id,
          timestamp: timestampStr,
          timestampMs,
          endLineIndex: lineIndex,
        });
      }
    }
  }

  // Flush trailing user with no response. NOT a resume point — see endLineIndex.
  if (currentUser) {
    pairs.push({
      pairIndex: pairIndex++,
      userContent: currentUser.content,
      userMessageId: currentUser.id,
      assistantContent: null,
      assistantMessageId: null,
      timestamp: currentUser.timestamp,
      timestampMs: currentUser.timestampMs,
      endLineIndex: null,
    });
  }

  return pairs;
}

export function ccPairToText(pair: CCPair): string {
  const parts: string[] = [];
  if (pair.userContent) parts.push(`[User] ${pair.userContent}`);
  if (pair.assistantContent) parts.push(`[Assistant] ${pair.assistantContent}`);
  return parts.join("\n\n");
}

export function ccPointId(projectDir: string, sessionId: string, pairIndex: number, chunk: number): string {
  return sessionPointId(`io-messages:cc:${projectDir}/${sessionId}:pair-${pairIndex}:chunk-${chunk}`);
}

export function chunkPairText(pair: CCPair, maxChars: number): string[] {
  const text = ccPairToText(pair);
  if (text.length <= maxChars) return [text];

  // Split long text, keeping user prefix on each chunk
  const userPrefix = pair.userContent ? `[User] ${pair.userContent}\n\n` : "";
  const assistantText = pair.assistantContent || "";

  if (userPrefix.length >= maxChars) {
    // User message itself exceeds limit — split it standalone
    return splitSessionText(text, maxChars);
  }

  const available = maxChars - userPrefix.length;
  const chunks: string[] = [];
  for (let i = 0; i < assistantText.length; i += available) {
    const slice = assistantText.slice(i, i + available);
    chunks.push(`${userPrefix}[Assistant] ${slice}`);
  }
  return chunks;
}

/** Split by UTF-16 length, optionally keeping surrogate pairs intact. */
export function splitSessionText(text: string, maxChars: number, preserveSurrogates = false): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + maxChars, text.length);
    if (preserveSurrogates && /[\uDC00-\uDFFF]/.test(text[end])) end--;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function sessionRecord(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

/** Normalise a native Codex message. Tool records and event echoes carry no dialogue. */
export function readCodexMessage(record: Record<string, unknown>) {
  if (record.type !== 'response_item') return;
  const item = sessionRecord(record.payload);
  if (item?.type !== 'message' || (item.role !== 'user' && item.role !== 'assistant')) return;
  const blockType = item.role === 'user' ? 'input_text' : 'output_text';
  const content = Array.isArray(item.content) ? item.content.flatMap(value => {
    const block = sessionRecord(value);
    return block?.type === blockType && typeof block.text === 'string' ? [block.text] : [];
  }).join('\n') : '';
  if (content.trim()) return { role: item.role, content, timestamp: typeof record.timestamp === 'string' ? record.timestamp : null };
}
