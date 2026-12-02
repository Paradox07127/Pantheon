# Project RSI review strategy

Pantheon can adopt one built-in strategy that includes a short extract of unresolved findings from the previous failed review. Adoption applies only to eligible follow-ups on a new source commit with the same signed delivery contract. It preserves the selected reviewer, tool permissions, ordinary review process and landing gate.

## Connect an evaluator

Configure the local daemon with these environment variables before starting it.

| Variable | Value |
| --- | --- |
| `PANTHEON_RSI_REGISTRY` | Absolute path to the operator-managed RSI `projects.json`. The evaluator must have a registered coding project for the same canonical repository root and approved readback checks. |
| `PANTHEON_RSI_EVIDENCE_DIR` | Absolute path to the evaluator's directory of signed candidate receipts. Use a directory outside all source roots and agent workspaces. |
| `PANTHEON_RSI_PUBLIC_KEY` | Absolute path to the approved evaluator's PEM Ed25519 public key. The daemon pins its fingerprint at startup. Coordinate issuer rotation with the operator. |

Only the public key and bounded receipt files belong on the consuming side. Keep the signing key with the independent evaluator. Registration and receipt creation take place at the evaluator. The current RSI bridge has no built-in export for these signed approval receipts. Connecting a project requires a registered root and approved checks. The desktop does not accept pasted attestations or execute their registered check commands.

The receipt file name is `<candidate_id>.json`. Its envelope contains the `ReviewStrategyAttestation` payload and a base64 Ed25519 signature over UTF-8 canonical JSON. The schema is versioned in the domain package and checked at the daemon boundary. The source hash names a completed treatment review with an exact adapter-input hash and known reviewer identity. The checks and dev pairs name independent receipts. The adopted implementation must match the recorded implementation digest, reviewer runtime, adapter version, explicitly configured model and effort. Three distinct eligible dev pairs, a known improvement, no regressions, and complete cost and finding checks are required.

## Apply and revoke

Use **Project → Deliveries → Workflow experiments → RSI review strategy**. Connect the matching registration, choose an eligible source review, then supply the evaluator's candidate identifier. Inspect its result and scope. Stop any active project-wide experiment before authorizing adoption. Limit the adoption by both number of reserved reviews and time. A review reserves an authorization atomically with scheduling. A reserved review that falls back to its regular prompt retains that reservation and its reason.

The daemon rechecks the certificate before reserving another review and again before native dispatch. Revoking a strategy is local and can be done during evaluator downtime. Pending review turns use the regular prompt when the strategy is revoked, expires, its runtime changes, or current evidence fails validation. Provenance distinguishes completed native delivery from a prepared or attempted input. Already sent reviews keep their historical attribution. No reviewer turn, RSI release, or external evaluation is started by connecting or revoking.
