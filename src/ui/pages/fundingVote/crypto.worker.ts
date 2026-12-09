type CryptoExports = {
  memory: WebAssembly.Memory;
  vote_alloc: (size: number) => number;
  vote_free: (pointer: number, size: number) => void;
  vote_execute: (pointer: number, size: number) => bigint;
};

let engine: Promise<CryptoExports> | undefined;

async function loadEngine() {
  const response = await fetch("/funding-vote/voting_engine.wasm", {
    credentials: "omit",
    mode: "same-origin",
    redirect: "error",
  });
  if (!response.ok) {
    throw new Error("Voting proof engine could not be loaded.");
  }
  const module = await WebAssembly.compile(await response.arrayBuffer());
  const instance = await WebAssembly.instantiate(module, {
    vote: {
      random_bytes: (pointer: number, length: number) => {
        const bytes = new Uint8Array(exports.memory.buffer, pointer, length);
        for (let i = 0; i < length; i += 65_536) {
          crypto.getRandomValues(bytes.subarray(i, i + 65_536));
        }
      },
    },
  });
  const exports = instance.exports as unknown as CryptoExports;
  return exports;
}

async function execute(input: unknown) {
  const wasm = await (engine ??= loadEngine());
  const request = new TextEncoder().encode(JSON.stringify(input));
  const pointer = wasm.vote_alloc(request.length);
  let reply: { error?: string; value?: unknown };
  try {
    new Uint8Array(wasm.memory.buffer, pointer, request.length).set(request);
    const result = wasm.vote_execute(pointer, request.length);
    const output = Number(result & 0xffffffffn);
    const size = Number(result >> 32n);
    try {
      reply = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          new Uint8Array(wasm.memory.buffer, output, size),
        ),
      );
    } finally {
      wasm.vote_free(output, size);
    }
  } finally {
    wasm.vote_free(pointer, request.length);
  }
  if (reply.error) {
    throw new Error(reply.error);
  }
  return reply.value;
}

self.onmessage = async ({
  data,
}: MessageEvent<{ id: number; input: unknown }>) => {
  try {
    self.postMessage({ id: data.id, value: await execute(data.input) });
  } catch (error) {
    self.postMessage({
      id: data.id,
      error: error instanceof Error ? error.message : "Voting proof failed.",
    });
  }
};
