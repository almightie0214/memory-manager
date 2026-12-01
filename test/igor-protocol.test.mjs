import test from "node:test";
import assert from "node:assert/strict";

import {
  IgorProtocolError,
  IgorRpcFrameDecoder,
  encodeIgorRpcFrame,
  parseIgorEventNotification,
} from "../dist/igor-protocol.js";

test("RPC framing is lossless across fragmented UTF-8 and coalesced frames", () => {
  const decoder = new IgorRpcFrameDecoder();
  const encoded = Buffer.from(
    encodeIgorRpcFrame({ jsonrpc: "2.0", id: 1, result: { text: "한글" } })
      + encodeIgorRpcFrame({ jsonrpc: "2.0", id: 2, result: null }),
    "utf8",
  );
  const splitInsideKorean = encoded.indexOf(Buffer.from("한", "utf8")) + 1;
  assert.deepEqual(decoder.push(encoded.subarray(0, splitInsideKorean)), []);
  const frames = decoder.push(encoded.subarray(splitInsideKorean));
  assert.deepEqual(frames, [
    { jsonrpc: "2.0", id: 1, result: { text: "한글" } },
    { jsonrpc: "2.0", id: 2, result: null },
  ]);
  decoder.finish();
});

test("RPC framing rejects malformed JSON, batch frames, invalid UTF-8, and unfinished EOF", () => {
  assert.throws(
    () => new IgorRpcFrameDecoder().push("{not-json}\n"),
    (error) => error instanceof IgorProtocolError && error.code === "RPC_MALFORMED_FRAME",
  );
  assert.throws(
    () => new IgorRpcFrameDecoder().push("[]\n"),
    (error) => error instanceof IgorProtocolError && error.code === "RPC_BATCH_UNSUPPORTED",
  );
  assert.throws(
    () => new IgorRpcFrameDecoder().push(Buffer.from([0xc3, 0x28, 0x0a])),
    (error) => error instanceof IgorProtocolError && error.code === "RPC_MALFORMED_FRAME",
  );
  const unfinished = new IgorRpcFrameDecoder();
  unfinished.push('{"jsonrpc":"2.0"');
  assert.throws(
    () => unfinished.finish(),
    (error) => error instanceof IgorProtocolError && error.code === "RPC_UNFINISHED_FRAME",
  );
});

test("only the unfinished frame is memory-bounded; complete semantic frames are not capped", () => {
  const decoder = new IgorRpcFrameDecoder(8);
  assert.throws(
    () => decoder.push("123456789"),
    (error) => error instanceof IgorProtocolError
      && error.code === "RPC_UNFINISHED_FRAME_BACKSTOP",
  );

  const complete = new IgorRpcFrameDecoder(8);
  const large = { jsonrpc: "2.0", id: 1, result: { text: "x".repeat(100_000) } };
  assert.deepEqual(complete.push(encodeIgorRpcFrame(large)), [large]);
});

test("semantic tool receipts remain typed protocol events", () => {
  const frame = {
    jsonrpc: "2.0",
    method: "igor.event",
    params: {
      request_id: 7,
      sequence: 1,
      event: {
        kind: "semantic",
        event: { type: "tool_use", name: "read_file", input: { path: "README.md" } },
      },
    },
  };
  assert.deepEqual(parseIgorEventNotification(frame), frame);
});
