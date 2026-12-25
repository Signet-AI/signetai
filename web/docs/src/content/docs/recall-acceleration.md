---
title: "Speed up recall"
description: "Run Signet's reranker and local embeddings on a native CPU runtime or a GPU."
---

Recall reranks its best candidates with a small local cross-encoder model. By default, the compiled Signet binary runs that model and the built-in embedding model on WebAssembly. That works everywhere but is slow on a busy machine. `signet accelerate` installs a native runtime, and optionally GPU support, and points Signet at it.

## Check what you have

```bash
signet accelerate
```

This prints the detected GPU, the installed runtime files, and the runtimes configured in your workspace. Add `--json` to `signet accelerate status` for machine-readable output.

## Pick a runtime

| Command | Runs | Installs |
|---|---|---|
| `signet accelerate cpu` | Embeddings and the cross-encoder on the native CPU runtime | The native runtime for your platform, a few tens of MB |
| `signet accelerate cuda` | The cross-encoder on an NVIDIA GPU; embeddings on the native CPU runtime | The native runtime and the CUDA libraries it needs, about 2.9 GB. Linux x64 with NVIDIA driver 525 or newer. |
| `signet accelerate metal` | The cross-encoder on an Apple silicon GPU; embeddings on the native CPU runtime | The native runtime |
| `signet accelerate off` | The cross-encoder and the built-in embedding model on WebAssembly again | Nothing |

If you use Ollama, OpenAI, llama.cpp, or another embedding provider, `accelerate` leaves your embeddings alone.

## Apply and verify

```bash
signet accelerate cpu
signet restart
signet remember "signet accelerate verification test"
signet accelerate verify
```

`verify` runs a recall and waits for the cross-encoder to answer on the configured device, up to `--timeout` seconds (default 120, minimum 5). It needs a memory that matches its test query, which is why the example saves one first. "Not verified" with an empty recall means the runtime wasn't checked, not that it is broken.

If the native, CUDA, or Metal runtime can't start, recall falls back to the default runtime and the daemon log says why.

## What changes when you switch

Native embeddings differ slightly from WebAssembly ones, so switching the embedding runtime re-embeds your stored memories in the background. Recall keeps using the current vectors until the new index is ready.

The command edits `agent.yaml` for you, keeps your comments and other keys, and saves the previous version as `agent.yaml.bak`. Downloaded runtimes live in `runtime/accelerators` inside your workspace.

## Configure by hand

These are the keys `accelerate` writes:

```yaml
embedding:
  runtime: onnxruntime
  onnxRuntimePath: /path/to/onnxruntime-node
memory:
  pipelineV2:
    reranker:
      device: cuda            # default, cpu, cuda, or metal
      onnxRuntimePath: /path/to/onnxruntime-node
      cudaLibraryPaths:
        - /path/to/cuda12/lib
```

- `onnxRuntimePath` is an `onnxruntime-node` package directory at the version your Signet build expects. For `device: cuda` it must include the CUDA provider.
- `cudaLibraryPaths` lists directories of CUDA 12 shared libraries, so you don't need a system CUDA install or `LD_LIBRARY_PATH`.

## Reranker settings

The reranker lives under `memory.pipelineV2.reranker`:

| Key | Default | Range | Meaning |
|---|---|---|---|
| `crossEncoderModel` | `mixedbread-ai/mxbai-rerank-xsmall-v1` | | Model downloaded on first use. Set `""` to skip the cross-encoder and rank by embeddings only. |
| `topN` | `20` | 1–100 | How many top candidates the reranker reads |
| `timeoutMs` | `2000` | 100–30000 | Deadline for one rerank |
| `device` | `default` | `default`, `cpu`, `cuda`, `metal` | Where the cross-encoder runs |
| `useExtractionModel` | `false` | | Rerank with your configured LLM instead. Errors from this reranker fail the recall. |

While the model is loading, busy, or too slow, recall ranks by embeddings instead. `meta.reranker` in the recall response says which reranker ran, on which device, and why it fell back.

See [Memory and recall](/memory/) for how reranking fits into recall.
