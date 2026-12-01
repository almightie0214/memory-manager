// transformers.js keeps cache and remote-model policy in process-global state. Pipeline construction
// must therefore serialize those settings: a consented setup may enable downloads only while it owns
// the environment, and ordinary runtime initialization always owns it with downloads disabled.
let transformerEnvironmentTail: Promise<void> = Promise.resolve();

type TransformersEnvironment = {
  env: { cacheDir: string; allowRemoteModels: boolean };
};

export async function withLocalTransformersEnvironment<T>(
  cacheDir: string,
  allowRemoteModels: boolean,
  operation: () => Promise<T>
): Promise<T> {
  const previous = transformerEnvironmentTail;
  let release: (() => void) | undefined;
  transformerEnvironmentTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;

  try {
    const transformers = await import("@huggingface/transformers") as unknown as TransformersEnvironment;
    const previousCacheDir = transformers.env.cacheDir;
    transformers.env.cacheDir = cacheDir;
    transformers.env.allowRemoteModels = allowRemoteModels;
    try {
      return await operation();
    } finally {
      transformers.env.cacheDir = previousCacheDir;
      // The runtime boundary is absolute: a setup must never leave a consented download policy behind.
      transformers.env.allowRemoteModels = false;
    }
  } finally {
    release?.();
  }
}
