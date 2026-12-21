# Inference

## No failover once a stream is open

The router tries the decision's target and then its fallbacks until one opens a stream. Once a stream is handed to the caller, the router does not switch to another backend: a failure ends the stream with an `error` event that carries the `partialText` received so far and the attempt list.

Why: a second backend would continue text it did not write, and the caller may already have consumed the first part.

Owner: `platform/daemon/src/inference/router/router.ts`.

## Only sterile ACPX targets retry empty responses

ACPX agents sometimes finish with no assistant message. Signet retries that in a fresh one-shot session only when the target is sterile (`isSterileAcpxTarget`): deny-all permissions, hooks disabled, and an empty tool catalog. Output that shows tool or permission activity is never treated as an empty completion.

Why: a target that can act may already have caused side effects, and a retry would repeat them.

Owner: `platform/daemon/src/inference/router/provider.ts`.
